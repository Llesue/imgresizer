/* ImgResizer Web — UI controller
 * File System Access write-back mode + local import/export mode,
 * WASM/native hybrid worker pool, dedicated thumbnail worker, EXIF
 * inspector, lightbox, presets, recent folders and offline thumb cache.
 * All processing stays on this machine; nothing is uploaded.
 */
(() => {
  "use strict";

  const I18N = window.I18N || { t: (s) => s, apply: () => {} };
  const t = I18N.t;

  const SETTINGS_KEY = "imgresizer-web-settings-v1";
  const PRESETS_KEY = "imgresizer-web-presets-v1";
  const DB_NAME = "imgresizer-web";
  const DB_VERSION = 4;
  const SUPPORTED_EXT = new Set(["jpg", "jpeg", "png", "webp", "bmp", "gif", "tif", "tiff"]);
  const INSPECT_START_BYTES = 256 * 1024;
  const INSPECT_MAX_BYTES = 32 * 1024 * 1024;
  const EXIF_BYTES = 8 * 1024 * 1024;
  const INSPECT_CONCURRENCY = 4;
  const INSPECT_WRITE_BATCH = 48;
  const WALK_READ_CONCURRENCY = 8;
  const GRID_RENDER_CHUNK = 80;
  const INFLIGHT_PIXEL_BUDGET = 64_000_000;
  const PREVIEW_MAX_SIDE = 720;
  const PREVIEW_QUALITY = 0.86;
  const DEFAULT_PREVIEW_HTML = t("点选任意文件<br>在这里查看样张");
  const FORMAT_LABEL = { jpeg: "JPG", png: "PNG", webp: "WEBP", bmp: "BMP", gif: "GIF", tiff: "TIFF" };
  const MIME_OUT = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
  const NATIVE_IN = new Set(["jpeg", "png", "webp", "bmp", "gif"]);
  const NATIVE_OUT = new Set(["jpeg", "png", "webp"]);
  const DEFAULTS = {
    mode: "short_edge",
    shortEdge: 1920,
    longEdge: 2560,
    fitW: 2560,
    fitH: 2560,
    percent: 50,
    format: "keep",
    quality: 82,
    background: "#ffffff",
    noUpscale: true,
    outputMode: "same",
    subfolder: "resized",
    suffix: "_1920",
    suffixEdited: false,
    recursive: false,
    engine: "auto",
    pngCompression: "default",
    view: "grid",
    activePreset: "builtin:standard",
  };
  const RECIPE_KEYS = [
    "mode", "shortEdge", "longEdge", "fitW", "fitH", "percent", "format", "quality",
    "background", "noUpscale", "outputMode", "subfolder", "recursive", "engine",
    "pngCompression", "suffixEdited", "suffix",
  ];
  const BUILTIN_PRESETS = [
    {
      id: "builtin:standard",
      name: t("标准 1920"),
      builtin: true,
      recipe: {
        mode: "short_edge", shortEdge: 1920, longEdge: 2560, fitW: 2560, fitH: 2560, percent: 50,
        format: "keep", quality: 82, background: "#ffffff", noUpscale: true, outputMode: "same",
        subfolder: "resized", recursive: false, engine: "auto", pngCompression: "default",
        suffixEdited: false, suffix: "_1920",
      },
    },
    {
      id: "builtin:web",
      name: t("网页 WebP 1600"),
      builtin: true,
      recipe: {
        mode: "short_edge", shortEdge: 1600, longEdge: 2560, fitW: 2560, fitH: 2560, percent: 50,
        format: "webp", quality: 78, background: "#ffffff", noUpscale: true, outputMode: "same",
        subfolder: "resized", recursive: false, engine: "auto", pngCompression: "default",
        suffixEdited: false, suffix: "_1600",
      },
    },
    {
      id: "builtin:thumb",
      name: t("缩略图 800"),
      builtin: true,
      recipe: {
        mode: "short_edge", shortEdge: 800, longEdge: 2560, fitW: 2560, fitH: 2560, percent: 50,
        format: "keep", quality: 80, background: "#ffffff", noUpscale: true, outputMode: "subfolder",
        subfolder: "thumbnails", recursive: false, engine: "auto", pngCompression: "default",
        suffixEdited: false, suffix: "_800",
      },
    },
  ];
  const EDGE_CHIPS = {
    short_edge: [720, 1080, 1440, 1920, 2560],
    long_edge: [1280, 1920, 2560, 3840],
  };
  const ORIENT_LABELS = {
    1: t("正常（不旋转）"), 2: t("水平镜像"), 3: t("旋转 180°"), 4: t("垂直镜像"),
    5: t("转置（镜像后旋转 90°）"), 6: t("顺时针旋转 90°"), 7: t("逆时针旋转 90°（转置镜像）"),
    8: t("逆时针旋转 90°"),
  };
  const THUMB_CACHE_VERSION = "t4";
  const META_CACHE_VERSION = "i3";
  const EXIF_CACHE_VERSION = "x3";
  const TILE_CACHE_VERSION = "h2";
  const TILE_SIZE = 1024;
  const TILE_QUALITY = 85;
  // Recycle only workers whose WASM linear memory high-water is actually large:
  // respawning a worker per heavy-but-cheap task (thumbnails, base previews)
  // made image loading noticeably slower.
  const WASM_RECYCLE_BYTES = 96 * 1024 * 1024;
  const TILE_CACHE_LIMIT = 2 * 1024 * 1024 * 1024;
  const TILE_CACHE_MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
  const THUMB_CACHE_LIMIT = 200 * 1024 * 1024;
  const THUMB_CACHE_MIN_BUDGET = 32 * 1024 * 1024;
  const THUMB_CACHE_QUOTA_RATIO = 0.05;
  const THUMB_CACHE_TARGET_RATIO = 0.8;
  const CACHE_MAX_IDLE_MS = 90 * 24 * 60 * 60 * 1000;
  // EXIF/GPS/serial numbers are sensitive: keep them in the local cache for a
  // much shorter period than thumbnails/image info.
  const EXIF_CACHE_MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
  const CACHE_TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000;
  const THUMB_QUALITY = 0.74;

  // ------------------------------------------------------------------ DOM
  const $ = (id) => document.getElementById(id);
  const ui = {
    heroRecipe: $("heroRecipe"),
    heroRecipeSub: $("heroRecipeSub"),
    rulerMark: document.querySelector(".recipe-ruler-mark"),
    compatWarning: $("compatWarning"),
    compatTitle: $("compatTitle"),
    compatText: $("compatText"),
    presetSelect: $("presetSelect"),
    presetSaveBtn: $("presetSaveBtn"),
    presetDeleteBtn: $("presetDeleteBtn"),
    presetForm: $("presetForm"),
    presetName: $("presetName"),
    presetFormCancel: $("presetFormCancel"),
    saveIndicator: $("saveIndicator"),
    saveIndicatorText: $("saveIndicatorText"),
    modeSeg: $("modeSeg"),
    edgeLabel: $("edgeLabel"),
    edgeValue: $("edgeValue"),
    edgeChips: $("edgeChips"),
    fitW: $("fitW"),
    fitH: $("fitH"),
    percentValue: $("percentValue"),
    percentChips: $("percentChips"),
    noUpscale: $("noUpscale"),
    dimExampleOut: $("dimExampleOut"),
    formatSeg: $("formatSeg"),
    qualityRow: $("qualityRow"),
    qualityRange: $("qualityRange"),
    qualityOut: $("qualityOut"),
    qualityNote: $("qualityNote"),
    pngRow: $("pngRow"),
    pngCompression: $("pngCompression"),
    bgRow: $("bgRow"),
    bgColor: $("bgColor"),
    bgHex: $("bgHex"),
    engineSeg: $("engineSeg"),
    engineHint: $("engineHint"),
    engineNote: $("engineNote"),
    outputSeg: $("outputSeg"),
    subfolderRow: $("subfolderRow"),
    subfolderName: $("subfolderName"),
    suffixInput: $("suffixInput"),
    suffixReset: $("suffixReset"),
    recursiveToggle: $("recursiveToggle"),
    startBtn: $("startBtn"),
    startLabel: $("startLabel"),
    startCount: $("startCount"),
    cancelBtn: $("cancelBtn"),
    actionSummary: $("actionSummary"),
    resetBtn: $("resetBtn"),
    langSeg: $("langSeg"),
    cacheInfo: $("cacheInfo"),
    clearCacheBtn: $("clearCacheBtn"),
    folderName: $("folderName"),
    statTotal: $("statTotal"),
    statSelected: $("statSelected"),
    statSize: $("statSize"),
    rescanBtn: $("rescanBtn"),
    changeFolderBtn: $("changeFolderBtn"),
    exportAgainBtn: $("exportAgainBtn"),
    summaryBanner: $("summaryBanner"),
    summaryStamp: $("summaryStamp"),
    summaryText: $("summaryText"),
    summaryActions: $("summaryActions"),
    exportZipBtn: $("exportZipBtn"),
    shareZipBtn: $("shareZipBtn"),
    summaryClose: $("summaryClose"),
    progressPanel: $("progressPanel"),
    progressTrack: $("progressTrack"),
    progressLabel: $("progressLabel"),
    progressCount: $("progressCount"),
    progressFill: $("progressFill"),
    progressFile: $("progressFile"),
    cancelBtnMain: $("cancelBtnMain"),
    viewSeg: $("viewSeg"),
    gridWrap: $("gridWrap"),
    thumbGrid: $("thumbGrid"),
    tableWrap: $("tableWrap"),
    selectAll: $("selectAll"),
    fileRows: $("fileRows"),
    emptyState: $("emptyState"),
    emptyTitle: $("emptyTitle"),
    emptyIntro: $("emptyIntro"),
    emptyNotes: $("emptyNotes"),
    dirModeActions: $("dirModeActions"),
    importModeActions: $("importModeActions"),
    pickBtn: $("pickBtn"),
    resumeBtn: $("resumeBtn"),
    resumeName: $("resumeName"),
    recentList: $("recentList"),
    importModeBtn: $("importModeBtn"),
    dirModeBtn: $("dirModeBtn"),
    importPickBtn: $("importPickBtn"),
    fileInput: $("fileInput"),
    previewFrame: $("previewFrame"),
    previewEmpty: $("previewEmpty"),
    previewEmptyText: $("previewEmptyText"),
    previewImg: $("previewImg"),
    previewInfo: $("previewInfo"),
    previewName: $("previewName"),
    previewPath: $("previewPath"),
    pvOrig: $("pvOrig"),
    pvOut: $("pvOut"),
    pvFmt: $("pvFmt"),
    pvFile: $("pvFile"),
    pvResultRow: $("pvResultRow"),
    pvResult: $("pvResult"),
    pvStamp: $("pvStamp"),
    exifPanel: $("exifPanel"),
    exifToggle: $("exifToggle"),
    exifBody: $("exifBody"),
    exifNote: $("exifNote"),
    mobileBar: $("mobileBar"),
    mobileSettingsBtn: $("mobileSettingsBtn"),
    mobileInfoBtn: $("mobileInfoBtn"),
    mobileExportBtn: $("mobileExportBtn"),
    mobileExportCount: $("mobileExportCount"),
    mobileStartBtn: $("mobileStartBtn"),
    mobileStartCount: $("mobileStartCount"),
    sheetBackdrop: $("sheetBackdrop"),
    settingsPanel: $("settingsPanel"),
    inspectorPanel: $("inspectorPanel"),
    settingsSheetClose: $("settingsSheetClose"),
    inspectorSheetClose: $("inspectorSheetClose"),
    lightbox: $("lightbox"),
    lbNo: $("lbNo"),
    lbName: $("lbName"),
    lbMeta: $("lbMeta"),
    lbCompare: $("lbCompare"),
    lbZoomOut: $("lbZoomOut"),
    lbZoomFit: $("lbZoomFit"),
    lbZoom100: $("lbZoom100"),
    lbZoomIn: $("lbZoomIn"),
    lbZoomLabel: $("lbZoomLabel"),
    lbClose: $("lbClose"),
    lbStage: $("lbStage"),
    lbPrev: $("lbPrev"),
    lbNext: $("lbNext"),
    lbViewport: $("lbViewport"),
    lbImg: $("lbImg"),
    lbCanvas: $("lbCanvas"),
    lb2dCanvas: $("lb2dCanvas"),
    lbPlaceholder: $("lbPlaceholder"),
    lbSpinner: $("lbSpinner"),
    lbTileLoading: $("lbTileLoading"),
    lbTileLoadingText: $("lbTileLoadingText"),
    lbHint: $("lbHint"),
    lbCaption: $("lbCaption"),
    lbInfoBtn: $("lbInfoBtn"),
    lbSelectBtn: $("lbSelectBtn"),
    toasts: $("toasts"),
    wasmB64: $("wasm-b64"),
    workerSrc: $("worker-src"),
    thumbWorkerSrc: $("thumb-worker-src"),
  };

  const supportsFSA = typeof window.showDirectoryPicker === "function";
  let wasmFailed = false;
  let wasmReady = false;

  // ---------------------------------------------------------------- state
  let settings = loadSettings();
  const state = {
    dirHandle: null,
    dirName: "",
    dirKey: "",
    importKey: "",
    items: [],
    activeId: null,
    status: "empty", // empty | scanning | ready | starting | processing
    cancelRequested: false,
    nextId: 1,
    scanSeq: 0,
    importMode: false,
    thumbHits: 0,
    thumbMisses: 0,
    exifHits: 0,
    inspectHits: 0,
    inspectMisses: 0,
    selCount: 0,
    selBytes: 0,
  };

  let renderedChipMode = null;
  let presetOptionsSig = "";
  let previewToken = 0;
  let previewUrl = null;
  let previewTimer = 0;
  let lastPreviewSig = null;
  let previewPendingAfterLightbox = false;
  let exifCollapsed = false;
  let exifRenderItemId = null;
  let lastSavedAt = null;
  let saveFailed = false;
  let settingsCommitTimer = 0;
  let settingsCommitPending = null;
  let itemMap = new Map();
  let zipBusy = false;
  let zipAbort = null;
  let zipProgress = 0;
  let preparedShare = null;
  let lastSummary = null;
  let cacheStats = { bytes: 0, count: 0, metaCount: 0, tileBytes: 0, tileCount: 0, exifCount: 0, exifBytes: 0 };
  const benchEvents = [];
  function recordBench(kind, ms, extra) {
    const entry = { kind, ms: Math.round(Number(ms) || 0), at: Date.now() };
    if (extra && typeof extra === "object") {
      for (const [k, v] of Object.entries(extra)) {
        if (v == null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") entry[k] = v;
      }
    }
    benchEvents.push(entry);
    if (benchEvents.length > 300) benchEvents.shift();
  }
  let cacheStatsLoaded = false;
  let thumbCacheBudget = THUMB_CACHE_LIMIT;
  let thumbCacheBudgetOverridden = false;
  let cacheMaintenancePromise = null;
  let cacheTrimming = false;
  let tileTrimPromise = null;
  let tileCacheEpoch = 0;
  let cacheGeneration = 0;
  let cacheClearing = false;
  const basePreviewMem = new Map();
  const canonicalInflight = new Map();
  let persistRequested = false;
  let customPresets = loadPresets();
  let recentDirs = [];

  // Thumbnail grid state
  let gridRenderGen = 0;
  let thumbGen = 0;
  let thumbQueue = [];
  let thumbActive = 0;
  let thumbObserver = null;
  const thumbVisible = new Set();

  // Lightbox state
  const lb = {
    open: false,
    itemId: null,
    zoomMode: "fit",
    scale: 1,
    fitScale: 1,
    x: 0,
    y: 0,
    // animation targets (current values stay in scale/x/y for compatibility)
    tscale: 1,
    tx: 0,
    ty: 0,
    alpha: 0,
    talpha: 0,
    vx: 0,
    vy: 0,
    tau: 90,
    raf: 0,
    lastTs: 0,
    vpLeft: 0, vpTop: 0, vpW: 0, vpH: 0, geoDirty: true,
    hasImage: false,
    gpuTexture: null,
    gpuKey: "",
    // A render batch is one image + source. Only a new batch may establish a
    // fit view; texture upgrades inside a batch must not touch the viewport.
    renderKey: "",
    presentedKey: "",
    sessionEpoch: 0,
    viewLocked: false,
    forceImg: false,
    afterLoadActual: false,
    naturalW: 0,
    naturalH: 0,
    src: "orig",
    url: null,
    loadToken: 0,
    drag: null,
    touch: null,
    prevFocus: null,
    baseLoading: false,
    // Tile/base pipeline state for large images. Small images keep the legacy
    // full-resolution texture / <img> path (baseFull === true).
    baseFull: true,
    baseW: 0,
    baseH: 0,
    baseBox: null,
    baseImage: null,
    placeholderBlur: false,
    tileMode: false,
  };

  const TILE_FADE_MS = 160;
  const BASE_MAX_SIDE = 2048;
  const CANVAS_TILE_BUDGET = 128 * 1024 * 1024;
  const lbTiles = {
    epoch: 0,
    writeEpoch: 0,
    sourceKey: "",
    meta: null,
    building: false,
    failed: false,
    metaLoading: false,
    visibleLoading: false,
    pending: new Set(),
    missing: new Set(),
    uploadRetries: new Map(),
    memTiles: new Map(),
    tiffBands: false,
    bandNeedsSessionMeta: false,
    bandQueue: [],
    bandQueuedTiles: new Set(),
    bandFailedTiles: new Set(),
    bandNeededTiles: new Map(),
    bandNeededTimer: 0,
    bandComplete: false,
    bandRunning: false,
    bandOpened: false,
    bandOpenedKey: "",
    bandOpenedEpoch: 0,
    bandOpening: null,
    bandOpeningKey: "",
    bandOpeningEpoch: 0,
    warmTimer: 0,
    canvasBitmaps: new Map(),
    canvasBytes: 0,
    canvasCtx: null,
    arrived: new Map(),
    uploadQueue: [],
    uploadRaf: 0,
    prefetchTimer: 0,
    lastScheduleSig: "",
    fadeRaf: 0,
  };
  let tileBuildChain = Promise.resolve();

  // ----------------------------------------------------------- small utils
  // One reusable collator: constructing Intl.Collator inside a sort comparator
  // was O(n log n) object allocations on large directories.
  const nameCollator = typeof Intl !== "undefined" && typeof Intl.Collator === "function"
    ? new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" })
    : null;
  const compareNames = (a, b) => nameCollator ? nameCollator.compare(a, b) : String(a).localeCompare(String(b));

  function fmtNum(v) {
    const r = Math.round(v * 100) / 100;
    return String(r);
  }

  function buildAutoSuffix(s) {
    switch (s.mode) {
      case "short_edge": return s.shortEdge >= 1 ? `_${Math.round(s.shortEdge)}` : "";
      case "long_edge": return s.longEdge >= 1 ? `_${Math.round(s.longEdge)}` : "";
      case "fit": {
        const hasW = s.fitW >= 1, hasH = s.fitH >= 1;
        if (hasW && hasH) return `_${Math.round(s.fitW)}x${Math.round(s.fitH)}`;
        if (hasW) return `_${Math.round(s.fitW)}w`;
        if (hasH) return `_${Math.round(s.fitH)}h`;
        return "";
      }
      case "percent": return s.percent > 0 ? `_${fmtNum(s.percent)}pct` : "";
      case "none": return s.format === "keep" ? "_clean" : "";
      default: return "";
    }
  }

  function sanitizeSuffix(str) {
    return String(str ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").slice(0, 64);
  }

  function sanitizeSubfolder(str) {
    return String(str ?? "")
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "")
      .replace(/^[\s.]+|[\s.]+$/g, "")
      .slice(0, 80);
  }

  function readNum(input) {
    const v = parseFloat(input.value);
    return Number.isFinite(v) && v > 0 ? v : 0;
  }

  function decodeBase64(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function extOf(name) {
    const m = /\.([^.]+)$/.exec(name);
    return m ? m[1].toLowerCase() : "";
  }

  function isSupportedFile(name) {
    return SUPPORTED_EXT.has(extOf(name));
  }

  function baseName(name) {
    return name.replace(/\.[^.]+$/, "");
  }

  function guessFormat(name) {
    const e = extOf(name);
    if (e === "jpg" || e === "jpeg") return "jpeg";
    if (e === "tif" || e === "tiff") return "tiff";
    return e;
  }

  function resolveOutFormat(inFmt, fmtSetting) {
    if (fmtSetting !== "keep") return fmtSetting;
    if (inFmt === "jpeg" || inFmt === "png" || inFmt === "webp") return inFmt;
    return "png";
  }

  function formatExt(fmt) {
    return fmt === "jpeg" ? "jpg" : fmt;
  }

  function fmtLabel(fmt) {
    return FORMAT_LABEL[fmt] || String(fmt || "?").toUpperCase();
  }

  function fmtClass(fmt) {
    const safe = String(fmt || "").replace(/[^A-Za-z0-9_-]/g, "");
    return `fmt-${safe || "unknown"}`;
  }

  function hexToRgb(hex) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || "");
    if (!m) return [255, 255, 255];
    return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
  }

  function formatBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return "0 B";
    if (n < 1024) return `${Math.round(n)} B`;
    const units = ["KB", "MB", "GB"];
    let v = n, i = -1;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2;
    return `${v.toFixed(digits)} ${units[i]}`;
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function translateErrorCode(code, args) {
    const a = args && typeof args === "object" ? args : {};
    switch (code) {
      case "empty": return t("图片为空");
      case "unknown_format": return t("无法识别的图片格式");
      case "header_truncated": return t("图片头部信息不完整或已损坏");
      case "unsupported_format": {
        switch (String(a.kind || "")) {
          case "psd": return t("暂不支持 PSD 文件，请先转换为 JPG / PNG / TIFF");
          case "heif": return t("暂不支持 HEIC / AVIF 文件，请先转换为 JPG / PNG / TIFF");
          case "isobmff": return t("暂不支持此容器格式，请先转换为 JPG / PNG / TIFF");
          case "pdf": return t("这是 PDF 文档，不是图片");
          case "archive": return t("这是压缩包，不是图片");
          case "svg": return t("暂不支持 SVG 矢量图，请先转换为 JPG / PNG / TIFF");
          case "text": return t("这是文本文件，不是图片");
          default: return t("暂不支持此文件格式，请先转换为 JPG / PNG / TIFF");
        }
      }
      case "too_large":
        return t("图片像素过大（约 {mp} MP），浏览器版单张上限约 100 MP", { mp: a.mp != null ? a.mp : "?" });
      case "output_too_large":
        return t("输出尺寸 {w}×{h}（约 {mp} MP）超过浏览器版 100 MP 上限，请设置更小的目标尺寸", {
          w: a.w != null ? a.w : "?", h: a.h != null ? a.h : "?", mp: a.mp != null ? a.mp : "?",
        });
      case "tiff_unsupported_large":
        return t("此 TIFF 变体（{reason}）不支持流式处理，且图片约 {mp} MP 过大", {
          reason: a.reason || "?", mp: a.mp != null ? a.mp : "?",
        });
      case "tiff_decode_failed":
        return t("TIFF 解码失败：{detail}", { detail: a.detail || t("未知错误") });
      case "decode_failed":
        return t("解码失败：{detail}", { detail: a.detail || t("未知错误") });
      case "read_header_failed":
        return t("读取图片头失败：{detail}", { detail: a.detail || t("未知错误") });
      case "read_dimensions_failed":
        return t("读取图片尺寸失败：{detail}", { detail: a.detail || t("未知错误") });
      case "zero_dimensions": return t("图片尺寸为 0");
      case "encode_failed":
        return t("编码失败：{detail}", { detail: a.detail || t("未知错误") });
      case "resize_failed": return t("缩放失败");
      default: return null;
    }
  }

  function translateMetaError(meta, fallback) {
    if (!meta || typeof meta !== "object") return fallback || t("无法读取图片信息");
    if (meta.errorCode) {
      const coded = translateErrorCode(String(meta.errorCode), meta.errorArgs);
      if (coded != null) return coded;
    }
    if (meta.error) return t(String(meta.error));
    return fallback || t("无法读取图片信息");
  }

  function coreErrorFromMeta(meta, fallback) {
    const err = new Error(translateMetaError(meta, fallback || t("处理失败")));
    if (meta && typeof meta === "object") {
      err.meta = meta;
      if (meta.errorCode) err.code = meta.errorCode;
      if (meta.errorArgs && typeof meta.errorArgs === "object") err.args = meta.errorArgs;
    }
    return err;
  }

  function normalizeInspectMeta(meta) {
    if (!meta || typeof meta !== "object") {
      return { ok: false, error: t("无法读取图片信息"), errorCode: "unknown_format", errorArgs: {} };
    }
    if (meta.ok) {
      const width = Math.max(0, Math.round(Number(meta.width) || 0));
      const height = Math.max(0, Math.round(Number(meta.height) || 0));
      const orientation = Math.min(8, Math.max(1, Math.round(Number(meta.orientation) || 1)));
      return {
        ok: true,
        format: String(meta.format || "unknown"),
        width,
        height,
        orientation,
        pixels: width * height,
        progressive: !!meta.progressive,
      };
    }
    const out = { ok: false, error: String(meta.error || t("无法读取图片信息")) };
    if (meta.errorCode) out.errorCode = String(meta.errorCode);
    if (meta.errorArgs && typeof meta.errorArgs === "object") {
      const args = {};
      for (const [k, v] of Object.entries(meta.errorArgs)) {
        if (v == null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") args[k] = v;
      }
      out.errorArgs = args;
    }
    return out;
  }

  function friendlyError(err) {
    if (!err) return t("未知错误");
    if (typeof err === "object") {
      if (err.code) {
        const coded = translateErrorCode(String(err.code), err.args || (err.meta && err.meta.errorArgs));
        if (coded != null) return coded;
      }
      if (err.meta && typeof err.meta === "object" && (err.meta.errorCode || err.meta.error)) {
        const msg = translateMetaError(err.meta, null);
        if (msg) return msg;
      }
    }
    const name = err.name || "";
    const raw = String(err.message || err);
    switch (name) {
      case "NotAllowedError": return t("没有写入权限（请在浏览器提示中允许编辑文件）");
      case "NoModificationAllowedError": return t("文件被占用或只读，无法写入");
      case "QuotaExceededError": return t("磁盘空间不足或配额受限");
      case "NotFoundError": return t("文件或文件夹不存在，可能已被移动或删除");
      case "SecurityError": return t("浏览器阻止了访问（请用 Chrome / Edge 打开本地页面或 localhost）");
      case "InvalidModificationError": return t("无法修改该文件");
      case "AbortError": return t("操作被中断");
      default: break;
    }
    if (/memory|unreachable|out of bounds|RuntimeError|too large|decode failed|demasiado|decodificaci/i.test(raw)) {
      return t("图片过大或解码失败，已跳过");
    }
    if (raw.startsWith("原生引擎不支持输出格式 ")) {
      return t("原生引擎不支持输出格式 {fmt}", { fmt: raw.slice("原生引擎不支持输出格式 ".length) });
    }
    if (raw.startsWith("原生编码器返回了 ")) {
      return t("原生编码器返回了 {type}", { type: raw.slice("原生编码器返回了 ".length) });
    }
    return raw ? t(raw) : t("未知错误");
  }

  function isBusy() {
    return zipBusy || state.status === "scanning" || state.status === "processing" || state.status === "starting";
  }

  function isMobileViewport() {
    try { return window.matchMedia("(max-width: 840px)").matches; } catch (_) { return window.innerWidth <= 840; }
  }

  function isMobileLike() {
    if (!supportsFSA) return true;
    if (isMobileViewport()) return true;
    if (/Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "")) return true;
    try {
      if ((navigator.maxTouchPoints || 0) > 1 && window.matchMedia("(pointer: coarse)").matches) return true;
    } catch (_) { /* ignore */ }
    return false;
  }

  function lowMemoryDevice() {
    const mem = Number(typeof navigator !== "undefined" && navigator.deviceMemory);
    return Number.isFinite(mem) && mem > 0 && mem <= 4;
  }

  function desiredPoolSize() {
    const hc = Math.max(1, Number(navigator.hardwareConcurrency) || 4);
    const cap = lowMemoryDevice() ? 2 : 4;
    if (state.importMode || isMobileViewport()) return Math.min(2, Math.max(1, hc - 1));
    return Math.min(cap, Math.max(2, hc - 1));
  }

  function thumbPoolSize() {
    const hc = Math.max(1, Number(navigator.hardwareConcurrency) || 4);
    const cap = lowMemoryDevice() ? 2 : 3;
    if (isMobileViewport()) return 1;
    if (state.importMode) return Math.min(2, Math.max(1, hc - 1));
    return Math.min(cap, Math.max(2, hc - 1));
  }

  function thumbMaxSide() {
    const dpr = Number(window.devicePixelRatio) || 1;
    return dpr >= 1.5 ? 360 : 240;
  }

  // ---------------------------------------------------------- IndexedDB
  let dbPromise = null;
  function openDb() {
    if (dbPromise) return dbPromise;
    const p = new Promise((resolve) => {
      if (typeof indexedDB === "undefined") { resolve(null); return; }
      let req;
      try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (_) { resolve(null); return; }
      req.onupgradeneeded = (event) => {
        try {
          const db = req.result;
          for (const name of ["handles", "thumbs", "exif", "kv", "meta", "cacheIndex", "tiles", "tileIndex"]) {
            if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
          }
          // v2 thumbnails had no lightweight index; drop them once so they
          // cannot linger as unreferenced blobs.
          if ((event.oldVersion || 0) < 3 && db.objectStoreNames.contains("thumbs")) {
            try { req.transaction.objectStore("thumbs").clear(); } catch (_) { /* ignore */ }
          }
        } catch (_) { /* ignore */ }
      };
      req.onsuccess = () => {
        const db = req.result;
        const drop = () => { if (dbPromise === p) dbPromise = null; };
        db.onversionchange = () => { try { db.close(); } catch (_) { /* ignore */ } drop(); };
        db.onclose = drop;
        resolve(db);
      };
      req.onerror = () => { if (dbPromise === p) dbPromise = null; resolve(null); };
      req.onblocked = () => { if (dbPromise === p) dbPromise = null; resolve(null); };
    });
    dbPromise = p;
    return dbPromise;
  }

  // Checked read: distinguishes a storage failure (ok:false) from a cache miss
  // (ok:true, value:null). Most callers only need idbGet(), but tile/cache paths
  // must not mistake a broken IndexedDB for "not cached".
  function idbGetChecked(store, key) {
    return openDb().then((db) => {
      if (!db) return { ok: false, value: null };
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(store, "readonly");
          const req = tx.objectStore(store).get(key);
          req.onsuccess = () => resolve({ ok: true, value: req.result ?? null });
          req.onerror = () => resolve({ ok: false, value: null });
          tx.onabort = () => resolve({ ok: false, value: null });
        } catch (_) { resolve({ ok: false, value: null }); }
      });
    }).catch(() => ({ ok: false, value: null }));
  }

  function idbGet(store, key) {
    return idbGetChecked(store, key).then((r) => (r.ok ? r.value : null));
  }

  function idbGetAll(store) {
    return openDb().then((db) => {
      if (!db) return [];
      return new Promise((resolve) => {
        try {
          const req = db.transaction(store, "readonly").objectStore(store).getAll();
          req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
          req.onerror = () => resolve([]);
        } catch (_) { resolve([]); }
      });
    }).catch(() => []);
  }

  // Keys only, via a key cursor — never materialises thumbnail blobs.
  function idbKeys(store) {
    return openDb().then((db) => {
      if (!db) return [];
      return new Promise((resolve) => {
        const keys = [];
        try {
          const req = db.transaction(store, "readonly").objectStore(store).openKeyCursor();
          req.onsuccess = () => {
            const cur = req.result;
            if (!cur) { resolve(keys); return; }
            keys.push(cur.key);
            cur.continue();
          };
          req.onerror = () => resolve(keys);
        } catch (_) { resolve(keys); }
      });
    }).catch(() => []);
  }

  // Batch read: one readonly transaction for many keys -> Map(key -> value).
  function idbGetMany(store, keys) {
    return openDb().then((db) => {
      const out = new Map();
      if (!db || !keys.length) return out;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(store, "readonly");
          const os = tx.objectStore(store);
          let pending = keys.length;
          const done = () => { if (--pending === 0) resolve(out); };
          for (const key of keys) {
            const req = os.get(key);
            req.onsuccess = () => { if (req.result !== undefined && req.result !== null) out.set(key, req.result); done(); };
            req.onerror = () => done();
          }
        } catch (_) { resolve(out); }
      });
    }).catch(() => new Map());
  }

  // Batch write: one readwrite transaction for many [key, value] pairs.
  function idbPutMany(store, entries) {
    return openDb().then((db) => {
      if (!db || !entries.length) return false;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(store, "readwrite");
          const os = tx.objectStore(store);
          for (const [key, value] of entries) os.put(value, key);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch (_) { resolve(false); }
      });
    }).catch(() => false);
  }

  // Thumbnail + its lightweight index record in a single transaction. Resolves
  // with the previous index record (if any) so callers can update size/count
  // without double-counting overwrites.
  function idbPutThumb(entry) {
    const generation = cacheGeneration;
    if (cacheClearing) return Promise.resolve({ ok: false, old: null });
    return openDb().then((db) => {
      if (!db) return { ok: false, old: null };
      if (cacheClearing || generation !== cacheGeneration) return { ok: false, old: null };
      return new Promise((resolve) => {
        let old = null;
        try {
          const tx = db.transaction(["thumbs", "cacheIndex"], "readwrite");
          const oldReq = tx.objectStore("cacheIndex").get(entry.key);
          oldReq.onsuccess = () => { old = oldReq.result || null; };
          tx.objectStore("thumbs").put(entry, entry.key);
          tx.objectStore("cacheIndex").put({ key: entry.key, bytes: entry.bytes, lastUsed: entry.lastUsed }, entry.key);
          tx.oncomplete = () => resolve({ ok: true, old });
          tx.onerror = () => resolve({ ok: false, old: null });
          tx.onabort = () => resolve({ ok: false, old: null });
        } catch (_) { resolve({ ok: false, old: null }); }
      });
    }).catch(() => ({ ok: false, old: null }));
  }

  function idbPutWithDb(db, store, value, key) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
      try {
        const tx = db.transaction(store, "readwrite");
        if (key !== undefined) tx.objectStore(store).put(value, key);
        else tx.objectStore(store).put(value);
        tx.oncomplete = () => finish(true);
        tx.onerror = () => finish(false);
        tx.onabort = () => finish(false);
      } catch (_) { finish(false); }
    });
  }

  function idbPut(store, value, key) {
    return openDb().then((db) => (db ? idbPutWithDb(db, store, value, key) : false)).catch(() => false);
  }

  // Cache entries (EXIF) must not repopulate a cache clear that started while
  // the write was waiting for IndexedDB to open.
  function idbPutCached(store, value, key) {
    const generation = cacheGeneration;
    if (cacheClearing) return Promise.resolve(false);
    return openDb().then((db) => {
      if (!db || cacheClearing || generation !== cacheGeneration) return false;
      return idbPutWithDb(db, store, value, key);
    }).catch(() => false);
  }

  function idbDelete(store, key) {
    return openDb().then((db) => {
      if (!db) return false;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(store, "readwrite");
          tx.objectStore(store).delete(key);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch (_) { resolve(false); }
      });
    }).catch(() => false);
  }

  function idbClear(store) {
    return openDb().then((db) => {
      if (!db) return false;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(store, "readwrite");
          tx.objectStore(store).clear();
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch (_) { resolve(false); }
      });
    }).catch(() => false);
  }

  // Delete many keys from several stores in one atomic transaction.
  function idbBatchDelete(stores, keys) {
    return openDb().then((db) => {
      if (!db || !keys.length) return false;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(stores, "readwrite");
          const names = Array.isArray(stores) ? stores : [stores];
          for (const name of names) {
            const os = tx.objectStore(name);
            for (const key of keys) os.delete(key);
          }
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch (_) { resolve(false); }
      });
    }).catch(() => false);
  }

  // ------------------------------------------------- persistent tile/base cache
  function tileCachePrefix(sourceKey) {
    return `tile|${TILE_CACHE_VERSION}|${sourceKey}|`;
  }

  function touchTileRecord(key, rec) {
    const now = Date.now();
    if (!rec || now - (Number(rec.lastUsed) || 0) < CACHE_TOUCH_INTERVAL_MS) return;
    if (cacheClearing) return;
    const epoch = tileCacheEpoch;
    const writeEpoch = lbTiles.writeEpoch || 0;
    const next = { ...rec, lastUsed: now };
    const bytes = Number(next.bytes) || (next.blob && next.blob.size) || (next.kind === "meta" ? 256 : 0);
    const idx = { key, bytes, kind: next.kind || "tile", sourceKey: next.sourceKey || "", lastUsed: now };
    openDb().then((db) => {
      if (!db) return;
      if (cacheClearing || epoch !== tileCacheEpoch || writeEpoch !== (lbTiles.writeEpoch || 0)) return;
      try {
        const tx = db.transaction(["tiles", "tileIndex"], "readwrite");
        tx.objectStore("tiles").put(next, key);
        tx.objectStore("tileIndex").put(idx, key);
        tx.onerror = () => {};
        tx.onabort = () => {};
      } catch (_) { /* ignore */ }
    }).catch(() => {});
  }

  async function tilePutEntries(entries) {
    if (!entries.length) return false;
    if (cacheClearing) return false;
    const epoch = tileCacheEpoch;
    const writeEpoch = lbTiles.writeEpoch || 0;
    const db = await openDb();
    if (!db) return false;
    // A cache clear happened while this write was waiting: do not repopulate
    // the just-cleared cache with stale in-flight data.
    if (cacheClearing || epoch !== tileCacheEpoch || writeEpoch !== (lbTiles.writeEpoch || 0)) return false;
    const oldEntries = new Map();
    const ok = await new Promise((resolve) => {
      try {
        // Atomic across tile blobs and their lightweight index.
        const tx = db.transaction(["tiles", "tileIndex"], "readwrite");
        const tiles = tx.objectStore("tiles");
        const index = tx.objectStore("tileIndex");
        for (const e of entries) {
          // Read the previous index record first so overwrites do not inflate
          // cacheStats (every band rewrites its meta record).
          const oldReq = index.get(e.key);
          oldReq.onsuccess = () => { if (oldReq.result) oldEntries.set(e.key, oldReq.result); };
          tiles.put(e.record, e.key);
          index.put({
            key: e.key, bytes: e.bytes, kind: e.kind, sourceKey: e.sourceKey,
            lastUsed: e.record.lastUsed || Date.now(),
          }, e.key);
        }
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch (_) { resolve(false); }
    });
    if (!ok) return false;
    if (cacheMaintenancePromise) {
      // Maintenance snapshots the index; recount after it finishes instead of
      // applying a delta that could double-count or vanish.
      try { await cacheMaintenancePromise; } catch (_) { /* ignore */ }
      if (cacheStatsLoaded) await recountCacheStats();
    } else {
      for (const e of entries) {
        const old = oldEntries.get(e.key);
        if (old) {
          cacheStats.tileBytes = Math.max(0, cacheStats.tileBytes - (Number(old.bytes) || 0));
          if (old.kind === "tile") cacheStats.tileCount = Math.max(0, cacheStats.tileCount - 1);
        }
        cacheStats.tileBytes += Number(e.bytes) || 0;
        if (e.kind === "tile") cacheStats.tileCount += 1;
      }
      if (cacheStatsLoaded) updateCacheUI();
    }
    if (cacheStats.tileBytes > TILE_CACHE_LIMIT) scheduleTileTrim();
    return true;
  }

  async function tileGetMetaChecked(sourceKey) {
    const key = tileCachePrefix(sourceKey) + "meta";
    const r = await idbGetChecked("tiles", key);
    if (!r.ok) return { ok: false, value: null };
    const rec = r.value;
    if (rec && rec.meta) {
      touchTileRecord(key, rec);
      return { ok: true, value: rec.meta };
    }
    return { ok: true, value: null };
  }

  async function tileGetMeta(sourceKey) {
    return (await tileGetMetaChecked(sourceKey)).value;
  }

  async function tileGetBaseChecked(sourceKey, bw, bh) {
    const key = tileCachePrefix(sourceKey) + `base|${bw}x${bh}`;
    const r = await idbGetChecked("tiles", key);
    if (!r.ok) return { ok: false, value: null };
    const rec = r.value;
    if (rec && rec.blob) {
      touchTileRecord(key, rec);
      return { ok: true, value: rec.blob };
    }
    return { ok: true, value: null };
  }

  async function tileGetBase(sourceKey, bw, bh) {
    return (await tileGetBaseChecked(sourceKey, bw, bh)).value;
  }

  async function tilePutBase(sourceKey, bw, bh, blob) {
    if (!blob) return false;
    const key = tileCachePrefix(sourceKey) + `base|${bw}x${bh}`;
    const ok = await tilePutEntries([{
      key, kind: "base", sourceKey, bytes: blob.size,
      record: { key, kind: "base", sourceKey, bw, bh, blob, lastUsed: Date.now() },
    }]);
    if (ok) memPutBasePreview(basePreviewKey(sourceKey, bw, bh), { blob, w: bw, h: bh, sourceKey });
    return ok;
  }

  function isLargePreviewDims(w, h) {
    const ww = Number(w) || 0;
    const hh = Number(h) || 0;
    return ww > 0 && hh > 0 && (ww * hh > 8_000_000 || Math.max(ww, hh) > 2560);
  }

  function canonicalPreviewBox(dims) {
    const w = Math.max(1, Number(dims && dims.w) || 1);
    const h = Math.max(1, Number(dims && dims.h) || 1);
    const scale = Math.min(1, BASE_MAX_SIDE / Math.max(w, h));
    return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
  }

  function basePreviewKey(sourceKey, w, h) {
    return `${sourceKey}|${w}x${h}`;
  }

  function memGetBasePreview(key) {
    const entry = basePreviewMem.get(key);
    if (!entry) return null;
    // Refresh LRU order.
    basePreviewMem.delete(key);
    basePreviewMem.set(key, entry);
    return entry;
  }

  function memPutBasePreview(key, entry) {
    if (!entry || !entry.blob) return;
    basePreviewMem.delete(key);
    basePreviewMem.set(key, entry);
    while (basePreviewMem.size > 16) {
      const oldest = basePreviewMem.keys().next().value;
      basePreviewMem.delete(oldest);
    }
  }

  function jpegEighthFitsCanonical(meta, canonBox) {
    const ori = Math.min(8, Math.max(1, Math.round(Number(meta && meta.orientation) || 1)));
    const mw = Number(meta && meta.width) || 0;
    const mh = Number(meta && meta.height) || 0;
    if (!(mw > 0 && mh > 0)) return false;
    const rawW = ori >= 5 ? mh : mw;
    const rawH = ori >= 5 ? mw : mh;
    const sw = Math.ceil(rawW / 8);
    const sh = Math.ceil(rawH / 8);
    const outW = ori >= 5 ? sh : sw;
    const outH = ori >= 5 ? sw : sh;
    return outW >= canonBox.w && outH >= canonBox.h;
  }

  function canonicalSourceMeta(item, src) {
    if (src === "out" && item && item.result && item.result.meta) {
      const m = item.result.meta;
      return {
        width: Number(m.width_out) || 0,
        height: Number(m.height_out) || 0,
        format: String(m.format_out || "png"),
        orientation: 1,
        progressive: false,
      };
    }
    return item && item.meta ? item.meta : {};
  }

  // One full decode per source file: the canonical (max-side 2048) preview is
  // shared by the inspector, lightbox base, and later derived thumbnails.
  async function ensureCanonicalPreview(item, src, dims) {
    const sourceKey = tileSourceKey(item, src);
    const box = canonicalPreviewBox(dims);
    const key = basePreviewKey(sourceKey, box.w, box.h);
    const mem = memGetBasePreview(key);
    if (mem && mem.blob) return mem;
    if (canonicalInflight.has(key)) return canonicalInflight.get(key);
    thumbPool.cancelByTagExcept("canon|", `canon|${sourceKey}`);
    const p = (async () => {
      let blob = null;
      let actualW = box.w;
      let actualH = box.h;
      const got = await tileGetBaseChecked(sourceKey, box.w, box.h).catch(() => ({ ok: false, value: null }));
      if (got && got.value) {
        blob = got.value;
      } else {
        const file = src === "out"
          ? await lightboxSourceFile(item, src)
          : (item.file || (item.fileHandle ? await item.fileHandle.getFile() : null));
        if (src !== "out" && file) item.file = file;
        if (!file) throw new Error(t("无法解码此图片"));
        const meta = canonicalSourceMeta(item, src);
        const reply = await thumbPool.requestCanonical(file, box.w, box.h, meta, `canon|${sourceKey}`);
        if (!reply || !reply.blob) throw new Error((reply && reply.error) || t("无法生成预览"));
        blob = reply.blob;
        actualW = Number(reply.width) || box.w;
        actualH = Number(reply.height) || box.h;
        tilePutBase(sourceKey, box.w, box.h, blob).catch(() => { /* best effort */ });
      }
      const entry = { blob, w: actualW || box.w, h: actualH || box.h, sourceKey, box };
      memPutBasePreview(key, entry);
      return entry;
    })();
    canonicalInflight.set(key, p);
    p.finally(() => {
      if (canonicalInflight.get(key) === p) canonicalInflight.delete(key);
    }).catch(() => { /* callers handle rejection */ });
    return p;
  }

  async function tileGetTileRecChecked(sourceKey, x, y) {
    const key = tileCachePrefix(sourceKey) + `t|${x}_${y}`;
    const r = await idbGetChecked("tiles", key);
    if (!r.ok) return { ok: false, value: null };
    if (r.value) touchTileRecord(key, r.value);
    return { ok: true, value: r.value };
  }

  async function tileGetTileRec(sourceKey, x, y) {
    return (await tileGetTileRecChecked(sourceKey, x, y)).value;
  }

  function bundleTileEntries(sourceKey, meta, payload) {
    const prefix = tileCachePrefix(sourceKey);
    const now = Date.now();
    const bytesView = payload instanceof Uint8Array
      ? payload
      : new Uint8Array(payload.buffer || payload, payload.byteOffset || 0, payload.byteLength);
    const tiles = [];
    const tileSize = Math.max(1, Number(meta.tile) || TILE_SIZE);
    for (const t of meta.tiles || []) {
      const off = Number(t.off) || 0;
      const len = Number(t.len) || 0;
      if (len <= 0 || off + len > bytesView.byteLength) continue;
      const bytes = bytesView.subarray(off, off + len);
      const blob = new Blob([bytes], { type: meta.mime || "image/jpeg" });
      // Store by tile-grid index (the renderer addresses tiles as tx_ty),
      // keeping pixel-space position for the record geometry.
      const ix = Math.floor((Number(t.x) || 0) / tileSize);
      const iy = Math.floor((Number(t.y) || 0) / tileSize);
      const key = `${prefix}t|${ix}_${iy}`;
      tiles.push({
        key, kind: "tile", sourceKey, bytes: blob.size,
        record: {
          key, kind: "tile", sourceKey, x: ix, y: iy, px: t.x, py: t.y, w: t.w, h: t.h,
          mime: meta.mime || "image/jpeg", blob, lastUsed: now,
        },
      });
    }
    return tiles;
  }

  function cacheBundleInMemory(sourceKey, meta, payload) {
    const tiles = bundleTileEntries(sourceKey, meta, payload);
    for (const entry of tiles) {
      const rec = entry.record;
      lbTiles.memTiles.set(`${sourceKey}|${rec.x}_${rec.y}`, rec);
    }
    return tiles.length;
  }

  async function tilePutBundle(sourceKey, meta, payload) {
    const tiles = bundleTileEntries(sourceKey, meta, payload);
    const metaKey = tileCachePrefix(sourceKey) + "meta";
    // Commit tile blobs + metadata in one transaction so a partial build can
    // never leave a meta record referencing missing tiles.
    tiles.push({
      key: metaKey, kind: "meta", sourceKey, bytes: 256,
      record: { key: metaKey, kind: "meta", sourceKey, meta, lastUsed: Date.now() },
    });
    const ok = await tilePutEntries(tiles);
    if (!ok) return false;
    // Persistent writes succeeded; memory fallback copies for this source are
    // no longer needed.
    for (const entry of tiles) {
      if (entry.kind === "tile") {
        const rec = entry.record;
        lbTiles.memTiles.delete(`${sourceKey}|${rec.x}_${rec.y}`);
      }
    }
    return true;
  }

  function scheduleTileTrim() {
    if (tileTrimPromise) return;
    trimTileCache();
  }

  // Trim tile/base/meta records to 80% of the budget. Serialized (single shared
  // promise) and deletes blob+index atomically in one transaction.
  function trimTileCache() {
    if (tileTrimPromise) return tileTrimPromise;
    tileTrimPromise = (async () => {
      const index = await idbGetAll("tileIndex");
      const live = [];
      let total = 0;
      for (const e of index) {
        if (!e || typeof e.key !== "string") continue;
        if (!e.key.startsWith(`tile|${TILE_CACHE_VERSION}|`)) continue;
        const bytes = Number(e.bytes) || 0;
        live.push({ key: e.key, bytes, kind: e.kind, lastUsed: Number(e.lastUsed) || 0 });
        total += bytes;
      }
      if (total <= TILE_CACHE_LIMIT) return;
      live.sort((a, b) => a.lastUsed - b.lastUsed);
      const target = TILE_CACHE_LIMIT * 0.8;
      const evict = [];
      for (const e of live) {
        if (total <= target) break;
        evict.push(e.key);
        total = Math.max(0, total - e.bytes);
      }
      if (!evict.length) return;
      await idbBatchDelete(["tiles", "tileIndex"], evict);
      await refreshTileStats();
    })().catch(() => { /* best effort */ }).finally(() => {
      tileTrimPromise = null;
    });
    return tileTrimPromise;
  }

  async function refreshTileStats() {
    const tileIndex = await idbGetAll("tileIndex");
    let tileBytes = 0, tileCount = 0;
    for (const e of tileIndex) {
      if (!e || typeof e.key !== "string" || !e.key.startsWith(`tile|${TILE_CACHE_VERSION}|`)) continue;
      tileBytes += Number(e.bytes) || 0;
      if (e.kind === "tile") tileCount += 1;
    }
    cacheStats = { ...cacheStats, tileBytes, tileCount };
    updateCacheUI();
  }

  // ------------------------------------------------------- worker pools
  const workerClient = (() => {
    let bootstrapped = false;
    let seq = 0;
    let queue = [];
    let slots = [];
    let everReady = false;
    let fatal = null;
    let deathTimes = [];
    let readyResolved = false;
    let resolveReady, rejectReady;
    const ready = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
    ready.catch(() => { /* handled by callers */ });

    // Decode the inlined base64 WASM once and compile it once; every worker
    // instantiates the same shared WebAssembly.Module instead of each one
    // re-decoding + recompiling on the main thread.
    let wasmModule = null;
    let wasmModulePromise = null;
    function loadWasmModule() {
      if (wasmModule) return Promise.resolve(wasmModule);
      if (!wasmModulePromise) {
        wasmModulePromise = Promise.resolve().then(async () => {
          let bytes;
          const el = ui.wasmB64;
          if (el && el.dataset && el.dataset.src) {
            const r = await fetch(el.dataset.src);
            if (!r.ok) throw new Error(t("WASM 加载失败：{status}", { status: r.status }));
            bytes = await r.arrayBuffer();
          } else {
            bytes = decodeBase64((el ? el.textContent : "").trim());
          }
          return WebAssembly.compile(bytes);
        }).then((mod) => {
          wasmModule = mod;
          return mod;
        }).catch((err) => {
          wasmModulePromise = null;
          throw err;
        });
      }
      return wasmModulePromise;
    }

    function failAll(err) {
      if (!fatal) fatal = err;
      if (!readyResolved) {
        readyResolved = true;
        try { rejectReady(err); } catch (_) { /* ignore */ }
      }
      const pending = queue.splice(0);
      for (const job of pending) { try { job.reject(err); } catch (_) { /* ignore */ } }
      for (const s of slots) {
        if (s.current) {
          const job = s.current.job;
          s.current = null;
          try { job.reject(err); } catch (_) { /* ignore */ }
        }
        s.dead = true;
        s.status = "dead";
        try { s.worker.terminate(); } catch (_) { /* ignore */ }
      }
      slots = [];
    }

    function emitReady() {
      everReady = true;
      if (!readyResolved) {
        readyResolved = true;
        resolveReady();
      }
    }

    function heavyBusy() {
      return slots.some((s) => s.current && s.current.job && s.current.job.heavy);
    }

    function nextJobIndex() {
      const hb = heavyBusy();
      for (let i = 0; i < queue.length; i++) {
        const j = queue[i];
        if (j.heavy && hb) continue;
        return i;
      }
      return -1;
    }

    function recycleSlot(slot) {
      if (!slot || slot.dead) return;
      slot.dead = true;
      slot.status = "dead";
      try { slot.worker.terminate(); } catch (_) { /* ignore */ }
      slots = slots.filter((s) => s !== slot);
      if (!fatal) spawn(true, false);
    }

    function pump() {
      if (fatal) return;
      while (queue.length) {
        const slot = slots.find((s) => s.status === "idle");
        if (!slot) break;
        const idx = nextJobIndex();
        if (idx < 0) break;
        const job = queue.splice(idx, 1)[0];
        if (!job) break;
        const id = job.id;
        slot.status = "busy";
        slot.current = { id, job };
        try {
          slot.worker.postMessage({ id, type: job.type, ...job.payload }, job.transfer || []);
        } catch (err) {
          slot.current = null;
          slot.status = "idle";
          try { job.reject(err); } catch (_) { /* ignore */ }
        }
      }
    }

    function handleDeath(slot, err) {
      if (slot.dead) return;
      slot.dead = true;
      slot.status = "dead";
      try { slot.worker.terminate(); } catch (_) { /* ignore */ }
      slots = slots.filter((s) => s !== slot);
      if (slot.current) {
        const job = slot.current.job;
        slot.current = null;
        try { job.reject(err); } catch (_) { /* ignore */ }
      }
      if (everReady && slot.canRespawn && !fatal) {
        // Bound respawn storms: repeated init failures within 10s make the
        // pool fail explicitly instead of retrying forever with no backoff.
        const now = Date.now();
        deathTimes = deathTimes.filter((t) => now - t < 10000);
        deathTimes.push(now);
        if (deathTimes.length >= 5) { failAll(err); return; }
        const delay = Math.min(1200, 120 * (2 ** (deathTimes.length - 1)));
        setTimeout(() => { if (!fatal && slots.length === 0) spawn(true, false); }, delay);
      } else if (slots.length === 0) {
        failAll(err);
        return;
      }
      pump();
    }

    function spawn(canRespawn, first) {
      if (fatal) return false;
      let worker, url;
      try {
        url = URL.createObjectURL(new Blob([ui.workerSrc.textContent], { type: "text/javascript" }));
        worker = new Worker(url);
        URL.revokeObjectURL(url);
      } catch (err) {
        // A replacement slot that cannot be constructed must not shrink the
        // pool silently: if no slot is alive, fail all queued work explicitly.
        if (first || slots.length === 0) failAll(err);
        return false;
      }
      const slot = { worker, status: "init", current: null, dead: false, canRespawn };
      slots.push(slot);
      worker.onmessage = (event) => {
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "ready") {
          slot.status = "idle";
          emitReady();
          pump();
          return;
        }
        if (msg.type === "init-error") {
          handleDeath(slot, new Error(msg.error || t("处理核心初始化失败")));
          return;
        }
        if (slot.current && msg.id === slot.current.id) {
          const job = slot.current.job;
          slot.current = null;
          slot.status = "idle";
          const wasmBytes = Number(msg.wasmBytes) || 0;
          const recycle = wasmBytes >= WASM_RECYCLE_BYTES;
          try { job.resolve(msg); } catch (_) { /* ignore */ }
          if (recycle) recycleSlot(slot);
          pump();
        }
      };
      worker.onerror = (event) => {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        const err = new Error((event && event.message) || t("处理核心异常退出"));
        handleDeath(slot, err);
      };
      loadWasmModule().then((mod) => {
        if (slot.dead) return;
        worker.postMessage({ type: "init", module: mod });
      }).catch((err) => {
        handleDeath(slot, err);
      });
      return true;
    }

    // Spawn workers lazily: init only asks for 1, requests grow the pool up to
    // desiredPoolSize() (max 4).
    function ensure(desiredSize) {
      if (fatal) return;
      const target = Math.max(1, Math.min(4, Math.round(desiredSize || 2)));
      let guard = 0;
      while (slots.length < target && guard++ < 8) {
        const first = !bootstrapped;
        bootstrapped = true;
        if (!spawn(true, first)) break;
        if (fatal) break;
      }
    }

    function request(type, payload, transfer) {
      ensure(desiredPoolSize());
      if (fatal) return Promise.reject(fatal);
      const job = { id: ++seq, type, payload, transfer, resolve: null, reject: null };
      if (type === "process" && payload) {
        const sp = Number(payload.sourcePixels) || 0;
        const fsz = Number(payload.fileSize) || 0;
        const fmt = String(payload.sourceFormat || "");
        const prog = !!payload.sourceProgressive;
        if (fmt === "tiff") {
          job.heavy = sp >= 80_000_000 || fsz >= 32 * 1024 * 1024;
        } else if (fmt === "jpeg") {
          // Progressive JPEG coefficient buffers scale with full source pixels;
          // baseline JPEG DCT-scaled processing stays small for normal photos.
          job.heavy = (prog && sp >= 32_000_000) || sp >= 120_000_000 || fsz >= 32 * 1024 * 1024;
        } else {
          job.heavy = sp >= 36_000_000 || fsz >= 24 * 1024 * 1024;
        }
      }
      const p = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      queue.push(job);
      pump();
      return p;
    }

    return {
      request,
      loadWasmModule,
      ready() { ensure(1); return ready; },
      size() { return slots.filter((s) => !s.dead).length; },
      queueLength() { return queue.length; },
      pending() { return slots.filter((s) => s.status === "busy").length; },
    };
  })();

  const thumbPool = (() => {
    let bootstrapped = false;
    let seq = 0;
    let queue = [];
    let slots = [];
    let fatal = null;
    let everReady = false;
    let deathTimes = [];

    function failAll(err) {
      if (!fatal) fatal = err;
      const pending = queue.splice(0);
      for (const job of pending) { try { job.reject(err); } catch (_) { /* ignore */ } }
      for (const s of slots) {
        if (s.busy) { const job = s.busy; s.busy = null; try { job.reject(err); } catch (_) { /* ignore */ } }
        // Fatal: release idle worker instances (and their WASM memory) too.
        s.dead = true;
        try { s.worker.terminate(); } catch (_) { /* ignore */ }
      }
      slots = [];
    }

    function abortError() {
      const err = new Error(t("操作已中断"));
      err.name = "AbortError";
      return err;
    }

    function nextJobIndex() {
      const hb = slots.some((s) => s.busy && s.busy.heavy);
      let best = -1;
      let bestPriority = -Infinity;
      for (let i = 0; i < queue.length; i++) {
        const j = queue[i];
        if (!j || j.cancelled) continue;
        if (j.heavy && hb) continue;
        // Priority with aging: jobs waiting longer gain priority so bursts of
        // higher-priority work cannot starve thumbnails/tiles indefinitely.
        const age = j.enqueuedAt ? Math.min(2, (nowMs() - j.enqueuedAt) / 4000) : 0;
        const p = (Number(j.priority) || 0) + age;
        if (p > bestPriority) { bestPriority = p; best = i; }
      }
      return best;
    }

    function recycleSlot(slot) {
      if (!slot || slot.dead) return;
      slot.dead = true;
      try { slot.worker.terminate(); } catch (_) { /* ignore */ }
      slots = slots.filter((s) => s !== slot);
      if (!fatal) spawn(true);
    }

    function pump() {
      if (fatal) return;
      while (queue.length) {
        const slot = slots.find((s) => s.ready && !s.busy);
        if (!slot) break;
        const idx = nextJobIndex();
        if (idx < 0) break;
        const job = queue.splice(idx, 1)[0];
        if (!job || job.cancelled) {
          if (job) { try { job.reject(abortError()); } catch (_) { /* ignore */ } }
          continue;
        }
        const id = job.id;
        slot.busy = job;
        if (job.t0 == null) job.t0 = nowMs();
        try {
          slot.worker.postMessage({
            id, type: job.type, file: job.file,
            targetW: job.targetW, targetH: job.targetH, quality: job.quality,
            format: job.format, background: job.background,
            sourceBlob: job.sourceBlob,
            wantCanonical: job.wantCanonical,
            canonicalW: job.canonicalW, canonicalH: job.canonicalH,
            sourceW: job.sourceW, sourceH: job.sourceH,
            sourceFormat: job.sourceFormat, sourceOrientation: job.sourceOrientation,
            options: job.options,
          });
        } catch (err) {
          slot.busy = null;
          try { job.reject(err); } catch (_) { /* ignore */ }
        }
      }
    }

    function cancelJobs(pred) {
      let count = 0;
      queue = queue.filter((job) => {
        let hit = false;
        try { hit = !!pred(job); } catch (_) { hit = false; }
        if (!hit) return true;
        count++;
        job.cancelled = true;
        try { job.reject(abortError()); } catch (_) { /* ignore */ }
        return false;
      });
      for (const slot of [...slots]) {
        if (!slot.busy) continue;
        let hit = false;
        try { hit = !!pred(slot.busy); } catch (_) { hit = false; }
        if (!hit) continue;
        const job = slot.busy;
        slot.busy = null;
        slot.dead = true;
        count++;
        try { slot.worker.terminate(); } catch (_) { /* ignore */ }
        slots = slots.filter((s) => s !== slot);
        try { job.reject(abortError()); } catch (_) { /* ignore */ }
        if (!fatal) spawn(true);
      }
      pump();
      return count;
    }

    function rejectFromReply(job, msg) {
      const err = new Error(msg.error || t("图像生成失败"));
      if (msg.errorCode) err.code = msg.errorCode;
      if (msg.errorArgs && typeof msg.errorArgs === "object") err.args = msg.errorArgs;
      try { job.reject(err); } catch (_) { /* ignore */ }
    }

    function handleDeath(slot, err) {
      if (slot.dead) return;
      slot.dead = true;
      try { slot.worker.terminate(); } catch (_) { /* ignore */ }
      slots = slots.filter((s) => s !== slot);
      if (slot.busy) {
        const job = slot.busy;
        slot.busy = null;
        try { job.reject(err); } catch (_) { /* ignore */ }
      }
      // A worker that already booted can die from a one-off OOM/exception.
      // Respawn a replacement instead of poisoning every later thumbnail,
      // preview and lightbox decode for the rest of the session, but bound
      // respawn storms the same way workerClient does.
      if (everReady && slot.canRespawn && !fatal) {
        const now = Date.now();
        deathTimes = deathTimes.filter((t) => now - t < 10000);
        deathTimes.push(now);
        if (deathTimes.length >= 5) { failAll(err); return; }
        const delay = Math.min(1200, 120 * (2 ** (deathTimes.length - 1)));
        setTimeout(() => { if (!fatal) spawn(true); }, delay);
      } else if (slots.length === 0) {
        failAll(err);
        return;
      }
      pump();
    }

    function spawn(canRespawn = true) {
      if (fatal) return false;
      let worker, url;
      try {
        url = URL.createObjectURL(new Blob([ui.thumbWorkerSrc.textContent], { type: "text/javascript" }));
        worker = new Worker(url);
        URL.revokeObjectURL(url);
      } catch (err) {
        if (slots.length === 0) failAll(err);
        return false;
      }
      const slot = { worker, busy: null, dead: false, ready: false, canRespawn };
      slots.push(slot);
      worker.onmessage = (event) => {
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "ready" || msg.type === "init-error") {
          // Even if WASM init failed, native codecs in this worker remain
          // usable, so release queued jobs instead of deadlocking.
          slot.ready = true;
          everReady = true;
          pump();
          return;
        }
        if (!slot.busy || msg.id !== slot.busy.id) return;
        const job = slot.busy;
        slot.busy = null;
        if (job.t0 != null) {
          recordBench(`worker-${job.type}`, nowMs() - job.t0, {
            ok: !!(msg.ok && (msg.blob || msg.bitmap || msg.payload)),
          });
        }
        const wasmBytes = Number(msg.wasmBytes) || 0;
        const recycle = wasmBytes >= WASM_RECYCLE_BYTES;
        if (msg.ok && (msg.blob || msg.bitmap || msg.payload)) job.resolve(msg);
        else rejectFromReply(job, msg);
        if (recycle) recycleSlot(slot);
        pump();
      };
      worker.onerror = (event) => {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        const err = new Error((event && event.message) || t("图像线程异常退出"));
        handleDeath(slot, err);
      };
      workerClient.loadWasmModule().then((mod) => {
        if (slot.dead) return;
        worker.postMessage({ type: "init", module: mod });
      }).catch(() => {
        // WASM unavailable: unblock native-only jobs.
        if (slot.dead) return;
        slot.ready = true;
        everReady = true;
        pump();
      });
      return true;
    }

    function ensure(desiredSize) {
      if (fatal) return;
      const target = Math.max(1, Math.min(4, Math.round(desiredSize || 2)));
      let guard = 0;
      while (slots.length < target && guard++ < 8) {
        bootstrapped = true;
        if (!spawn(true)) break;
        if (fatal) break;
      }
    }

    function metaFields(meta) {
      const m = meta && typeof meta === "object" ? meta : null;
      return {
        sourceW: m ? Number(m.width) || 0 : 0,
        sourceH: m ? Number(m.height) || 0 : 0,
        sourceFormat: m ? String(m.format || "") : "",
        sourceOrientation: m ? Number(m.orientation) || 1 : 1,
      };
    }

    function heavyImageJob(meta, file, type) {
      if (type === "tiles") return true;
      const m = meta && typeof meta === "object" ? meta : null;
      const px = m ? (Number(m.width) || 0) * (Number(m.height) || 0) : 0;
      const fmt = m ? String(m.format || "") : "";
      const prog = !!(m && m.progressive);
      const fsz = Number(file && file.size) || 0;
      if (fmt === "jpeg") {
        // Baseline JPEG DCT thumbnails/previews decode only a few MP even for
        // 250MP originals; only progressive/super-large input copies need the
        // exclusive heavy slot.
        return (prog && px >= 120_000_000) || px >= 300_000_000 || fsz >= 128 * 1024 * 1024;
      }
      if (fmt === "tiff") {
        // TIFF decodes stream from a full WASM input copy, so huge files keep
        // the exclusive heavy slot; foreground previews preempt thumbnails.
        return px >= 160_000_000 || fsz >= 32 * 1024 * 1024;
      }
      return px >= 40_000_000 || fsz >= 24 * 1024 * 1024;
    }

    function enqueueJob(job, front) {
      ensure(thumbPoolSize());
      if (fatal) return Promise.reject(fatal);
      // A foreground preview/canonical decode should not wait behind a heavy
      // background thumbnail. Cancel queued/running heavy thumb jobs; their
      // generateThumb() promise catches AbortError and retries later.
      if ((Number(job.priority) || 0) >= 2 && job.heavy && job.type !== "thumb") {
        cancelJobs((j) => j.type === "thumb" && j.heavy);
      }
      // Create the Promise and hook its setters BEFORE pump(): a synchronous
      // postMessage failure inside pump() must reject this job instead of
      // calling undefined handlers and leaving the promise pending forever.
      const promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      if (front) queue.unshift(job);
      else queue.push(job);
      pump();
      return promise;
    }

    function request(file, targetW, targetH, quality, meta, opts = {}) {
      if (fatal) return Promise.reject(fatal);
      const job = {
        id: ++seq, type: "thumb", file,
        targetW: targetW || 0, targetH: targetH || 0, quality,
        priority: 1, enqueuedAt: nowMs(),
        tag: opts.tag || "",
        wantCanonical: !!opts.wantCanonical,
        canonicalW: Number(opts.canonicalW) || 0,
        canonicalH: Number(opts.canonicalH) || 0,
        heavy: heavyImageJob(meta, file, "thumb"),
        ...metaFields(meta), resolve: null, reject: null,
      };
      return enqueueJob(job, false);
    }

    // Lightbox decodes jump the queue ahead of thumbnails; the resulting
    // ImageBitmap is transferred (not copied) to the page for GPU upload.
    function requestDecode(file, targetW, targetH, meta, tag) {
      ensure(thumbPoolSize());
      if (fatal) return Promise.reject(fatal);
      const job = {
        id: ++seq, type: "decode", file, targetW: targetW || 0, targetH: targetH || 0, priority: 2,
        tag: tag || "",
        heavy: heavyImageJob(meta, file, "decode"),
        ...metaFields(meta), resolve: null, reject: null,
      };
      return enqueueJob(job, true);
    }

    // Inspector previews and lightbox base previews jump ahead of thumbnails.
    function requestPreview(file, targetW, targetH, format, background, meta, tag) {
      ensure(thumbPoolSize());
      if (fatal) return Promise.reject(fatal);
      const job = {
        id: ++seq, type: "preview", file, targetW, targetH, quality: PREVIEW_QUALITY,
        format, background, priority: 2, tag: tag || "",
        heavy: heavyImageJob(meta, file, "preview"), enqueuedAt: nowMs(),
        ...metaFields(meta), resolve: null, reject: null,
      };
      return enqueueJob(job, true);
    }

    // Generate a canonical (max-side 2048) preview blob once per source file.
    function requestCanonical(file, targetW, targetH, meta, tag) {
      if (fatal) return Promise.reject(fatal);
      const job = {
        id: ++seq, type: "canonical", file,
        targetW: targetW || 0, targetH: targetH || 0, quality: PREVIEW_QUALITY,
        format: "webp", background: [255, 255, 255],
        priority: 2, tag: tag || "",
        heavy: heavyImageJob(meta, file, "preview"), enqueuedAt: nowMs(),
        ...metaFields(meta), resolve: null, reject: null,
      };
      return enqueueJob(job, true);
    }

    // Fast re-render/format conversion from an already-decoded preview blob.
    function requestRender(sourceBlob, targetW, targetH, format, background, quality, meta, tag, priority = 2) {
      if (fatal) return Promise.reject(fatal);
      const job = {
        id: ++seq, type: "render", sourceBlob,
        targetW: targetW || 0, targetH: targetH || 0,
        format: format || "webp", background,
        quality: Number(quality) || PREVIEW_QUALITY,
        priority: Number(priority) || 1, tag: tag || "", heavy: false,
        enqueuedAt: nowMs(), ...metaFields(meta), resolve: null, reject: null,
      };
      return enqueueJob(job, priority >= 2);
    }

    // High-resolution tile bundle build for the persistent lightbox cache.
    // Lowest priority; the serial tile build chain keeps at most one big
    // decode/tile job in flight, and abort tags let navigation cancel it.
    function requestTiles(file, options, meta, tag) {
      if (fatal) return Promise.reject(fatal);
      const job = {
        id: ++seq, type: "tiles", file, options: options || {}, priority: 0, heavy: true, enqueuedAt: nowMs(),
        tag: tag || "", ...metaFields(meta), resolve: null, reject: null,
      };
      return enqueueJob(job, false);
    }

    function cancelByTag(prefix) {
      const p = String(prefix || "");
      if (!p) return 0;
      return cancelJobs((job) => !!job.tag && String(job.tag).startsWith(p));
    }

    function cancelByTagExcept(prefix, keepPrefix) {
      const p = String(prefix || "");
      const keep = String(keepPrefix || "");
      if (!p) return 0;
      return cancelJobs((job) => {
        const tag = job && job.tag ? String(job.tag) : "";
        return !!tag && tag.startsWith(p) && !(keep && tag.startsWith(keep));
      });
    }

    return {
      request, requestPreview, requestDecode, requestTiles,
      requestCanonical, requestRender,
      cancelByTag, cancelByTagExcept,
      size() { return slots.length; },
      pending() { return slots.filter((s) => s.busy).length; },
    };
  })();

  // Dedicated TIFF tile session worker: holds the compressed input in WASM
  // once and answers per-tile-row band requests without re-reading the file.
  const tileWorker = (() => {
    let worker = null;
    let initPromise = null;
    let initResolve = null;
    let initReject = null;
    let seq = 0;
    const pending = new Map();

    function failAll(err) {
      if (initReject) {
        const r = initReject;
        initResolve = null;
        initReject = null;
        try { r(err); } catch (_) { /* ignore */ }
      }
      for (const job of pending.values()) {
        try { job.reject(err); } catch (_) { /* ignore */ }
      }
      pending.clear();
    }

    function spawn() {
      if (worker) return initPromise;
      let w, url;
      try {
        url = URL.createObjectURL(new Blob([ui.thumbWorkerSrc.textContent], { type: "text/javascript" }));
        w = new Worker(url);
        URL.revokeObjectURL(url);
      } catch (err) {
        initPromise = Promise.reject(err);
        return initPromise;
      }
      worker = w;
      initPromise = new Promise((resolve, reject) => {
        initResolve = resolve;
        initReject = reject;
      });
      w.onmessage = (event) => {
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "ready") {
          // wasm:false means the shared core failed to instantiate; tile
          // sessions cannot work, so reject with the real cause now.
          if (msg.wasm === false) {
            const err = new Error(msg.error || t("瓦片会话初始化失败"));
            failAll(err);
            close();
            return;
          }
          if (initResolve) {
            const r = initResolve;
            initResolve = null;
            initReject = null;
            r();
          }
          return;
        }
        if (msg.type === "init-error") {
          const err = new Error(msg.error || t("处理核心初始化失败"));
          failAll(err);
          close();
          return;
        }
        const job = pending.get(msg.id);
        if (!job) return;
        pending.delete(msg.id);
        if (msg.ok) {
          try { job.resolve(msg); } catch (_) { /* ignore */ }
          return;
        }
        const err = new Error(msg.error || t("图像生成失败"));
        if (msg.errorCode) err.code = msg.errorCode;
        if (msg.errorArgs && typeof msg.errorArgs === "object") err.args = msg.errorArgs;
        try { job.reject(err); } catch (_) { /* ignore */ }
      };
      w.onerror = (event) => {
        if (worker !== w) return;
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        const err = new Error((event && event.message) || t("图像线程异常退出"));
        failAll(err);
        close();
      };
      workerClient.loadWasmModule().then((mod) => {
        if (worker !== w) return;
        w.postMessage({ type: "init", module: mod });
      }).catch((err) => {
        if (worker !== w) return;
        failAll(err);
        close();
      });
      return initPromise;
    }

    function request(type, payload) {
      const p = spawn();
      // Capture this session's worker instance: a synchronous close()+respawn
      // before the promise microtask runs must not route the old request to the
      // new worker or mix its pending Map.
      const session = worker;
      return p.then(() => new Promise((resolve, reject) => {
        if (!session || session !== worker) { reject(new Error(t("处理核心尚未就绪"))); return; }
        const id = ++seq;
        pending.set(id, { resolve, reject });
        try {
          session.postMessage({ id, type, ...payload });
        } catch (err) {
          pending.delete(id);
          reject(err);
        }
      }));
    }

    function open(file, options, key) {
      return request("tile-open", { file, options: options || {}, key: key || "" });
    }
    function band(tyStart, tyEnd, txStart, txEnd) {
      return request("tile-band", { tyStart, tyEnd, txStart, txEnd });
    }
    function close() {
      const w = worker;
      worker = null;
      initPromise = null;
      const err = new Error(t("操作已中断"));
      err.name = "AbortError";
      for (const job of pending.values()) {
        try { job.reject(err); } catch (_) { /* ignore */ }
      }
      pending.clear();
      if (initReject) {
        const r = initReject;
        initResolve = null;
        initReject = null;
        try { r(err); } catch (_) { /* ignore */ }
      }
      // The next band request must reopen the tile session on the fresh
      // worker instead of assuming this app-side flag is still valid.
      lbTiles.bandOpened = false;
      lbTiles.bandOpenedKey = "";
      lbTiles.bandOpenedEpoch = 0;
      if (w) {
        // terminate() immediately releases the WASM instance and session
        // memory; posting tile-close first would never be processed.
        try { w.terminate(); } catch (_) { /* ignore */ }
      }
    }

    return { open, band, close };
  })();

  // -------------------------------------------------- worker payload helpers
  function buildWorkerOptions(s) {
    const opts = {
      mode: s.mode,
      value: 0,
      format: s.format,
      quality: s.quality,
      background: hexToRgb(s.background),
      noUpscale: s.noUpscale,
      pngCompression: s.pngCompression || "default",
    };
    if (s.mode === "short_edge") opts.value = s.shortEdge;
    else if (s.mode === "long_edge") opts.value = s.longEdge;
    else if (s.mode === "percent") opts.value = s.percent;
    else if (s.mode === "fit") {
      if (s.fitW >= 1) opts.width = Math.round(s.fitW);
      if (s.fitH >= 1) opts.height = Math.round(s.fitH);
    }
    return opts;
  }

  function canUseNative(item, outFmt, runSettings) {
    if (runSettings.engine === "wasm") return false;
    const inFmt = item.meta && item.meta.format;
    if (!NATIVE_IN.has(inFmt) || !NATIVE_OUT.has(outFmt)) return false;
    // Explicit PNG compression levels only exist in the WASM encoder, so route
    // those jobs there instead of silently ignoring the setting.
    if (outFmt === "png" && (runSettings.pngCompression === "fast" || runSettings.pngCompression === "best")) return false;
    // Huge JPEGs go through the WASM DCT-scaled decoder: the browser would
    // otherwise materialise the full 100-300 MP bitmap before resizing.
    if (inFmt === "jpeg") {
      const w = Number(item.meta && item.meta.width) || 0;
      const h = Number(item.meta && item.meta.height) || 0;
      if (w * h > 24_000_000 || Math.max(w, h) > 6000 || (Number(item.size) || 0) > 12 * 1024 * 1024) return false;
    }
    return typeof createImageBitmap === "function" && typeof OffscreenCanvas !== "undefined";
  }

  // ------------------------------------------------------- settings & presets
  function loadSettings() {
    let saved = null;
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch (_) { /* ignore */ }
    const s = { ...DEFAULTS };
    if (saved && typeof saved === "object") {
      for (const k of Object.keys(DEFAULTS)) {
        if (!(k in saved)) continue;
        const def = DEFAULTS[k];
        if (typeof def === "boolean" && typeof saved[k] === "boolean") s[k] = saved[k];
        else if (typeof def === "number" && typeof saved[k] === "number" && Number.isFinite(saved[k])) s[k] = saved[k];
        else if (typeof def === "string" && typeof saved[k] === "string") s[k] = saved[k];
      }
      if (typeof saved.activePreset !== "string") s.activePreset = "";
    }
    if (!["short_edge", "long_edge", "fit", "percent", "none"].includes(s.mode)) s.mode = DEFAULTS.mode;
    if (!["keep", "jpeg", "png", "webp"].includes(s.format)) s.format = DEFAULTS.format;
    if (!["same", "subfolder"].includes(s.outputMode)) s.outputMode = DEFAULTS.outputMode;
    if (!["grid", "list"].includes(s.view)) s.view = DEFAULTS.view;
    if (!["auto", "wasm"].includes(s.engine)) s.engine = DEFAULTS.engine;
    if (!["default", "fast", "best"].includes(s.pngCompression)) s.pngCompression = DEFAULTS.pngCompression;
    if (!/^#[0-9a-fA-F]{6}$/.test(s.background)) s.background = DEFAULTS.background;
    s.quality = Math.min(100, Math.max(1, Math.round(s.quality)));
    if (!s.suffixEdited) s.suffix = buildAutoSuffix(s);
    return s;
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
      saveFailed = false;
      lastSavedAt = new Date();
    } catch (_) {
      saveFailed = true;
    }
    updateSaveIndicator();
    return !saveFailed;
  }

  function loadPresets() {
    try {
      const raw = localStorage.getItem(PRESETS_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      const out = [];
      for (const item of arr) {
        if (!item || typeof item !== "object") continue;
        if (typeof item.id !== "string" || !item.id.startsWith("custom:")) continue;
        if (typeof item.name !== "string" || !item.name.trim()) continue;
        out.push({ id: item.id, name: item.name.trim().slice(0, 24), builtin: false, recipe: item.recipe || {} });
      }
      return out.slice(0, 40);
    } catch (_) { return []; }
  }

  function savePresets() {
    try {
      localStorage.setItem(PRESETS_KEY, JSON.stringify(customPresets));
      return true;
    } catch (_) {
      return false;
    }
  }

  function allPresets() {
    return [...BUILTIN_PRESETS, ...customPresets];
  }

  function findPreset(id) {
    if (!id) return null;
    return allPresets().find((p) => p.id === id) || null;
  }

  function normalizeRecipe(raw) {
    const r = { ...DEFAULTS };
    if (raw && typeof raw === "object") {
      for (const k of RECIPE_KEYS) {
        if (!(k in raw)) continue;
        const def = DEFAULTS[k];
        if (typeof def === "boolean" && typeof raw[k] === "boolean") r[k] = raw[k];
        else if (typeof def === "number" && typeof raw[k] === "number" && Number.isFinite(raw[k])) r[k] = raw[k];
        else if (typeof def === "string" && typeof raw[k] === "string") r[k] = raw[k];
      }
    }
    if (!["short_edge", "long_edge", "fit", "percent", "none"].includes(r.mode)) r.mode = DEFAULTS.mode;
    if (!["keep", "jpeg", "png", "webp"].includes(r.format)) r.format = DEFAULTS.format;
    if (!["same", "subfolder"].includes(r.outputMode)) r.outputMode = DEFAULTS.outputMode;
    if (!["auto", "wasm"].includes(r.engine)) r.engine = DEFAULTS.engine;
    if (!["default", "fast", "best"].includes(r.pngCompression)) r.pngCompression = DEFAULTS.pngCompression;
    if (!/^#[0-9a-fA-F]{6}$/.test(r.background)) r.background = DEFAULTS.background;
    r.quality = Math.min(100, Math.max(1, Math.round(r.quality)));
    if (!r.suffixEdited) r.suffix = buildAutoSuffix(r);
    return r;
  }

  function snapshotRecipe(s) {
    const r = {};
    for (const k of RECIPE_KEYS) r[k] = s[k];
    if (!r.suffixEdited) r.suffix = buildAutoSuffix(r);
    return r;
  }

  function recipeEqual(a, b) {
    for (const k of RECIPE_KEYS) {
      if (k === "suffix" && !a.suffixEdited && !b.suffixEdited) continue;
      if (a[k] !== b[k]) return false;
    }
    return true;
  }

  function resolveActivePresetOnLoad() {
    if (settings.activePreset && findPreset(settings.activePreset)) return;
    const mine = snapshotRecipe(settings);
    const match = allPresets().find((p) => recipeEqual(mine, normalizeRecipe(p.recipe)));
    settings.activePreset = match ? match.id : "";
  }

  function updateSaveIndicator() {
    if (!ui.saveIndicator || !ui.saveIndicatorText) return;
    const preset = findPreset(settings.activePreset);
    let dirty = false;
    if (preset) dirty = !recipeEqual(snapshotRecipe(settings), normalizeRecipe(preset.recipe));
    const clock = lastSavedAt
      ? lastSavedAt.toLocaleTimeString(I18N.lang === "zh-CN" ? "zh-CN" : I18N.lang, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" })
      : "";
    ui.saveIndicator.classList.toggle("is-dirty", dirty);
    ui.saveIndicator.classList.toggle("is-saved", !dirty && !saveFailed);
    ui.saveIndicator.classList.toggle("is-error", saveFailed);
    if (saveFailed) ui.saveIndicatorText.textContent = t("设置保存失败：浏览器存储不可用或已满");
    else if (dirty) ui.saveIndicatorText.textContent = t("已自动保存 · 配方已修改{clock}", { clock: clock || "" });
    else ui.saveIndicatorText.textContent = t("设置已自动保存{clock}", { clock: clock ? ` · ${clock}` : "" });
  }

  function renderPresetSelect() {
    if (!ui.presetSelect) return;
    const activeId = settings.activePreset;
    const active = findPreset(activeId);
    const cur = active ? activeId : "";
    const sig = `${active ? "a" : "u"}|`
      + BUILTIN_PRESETS.map((p) => p.id + ":" + p.name).join(",")
      + "||" + customPresets.map((p) => p.id + ":" + p.name).join(",");
    if (sig !== presetOptionsSig) {
      presetOptionsSig = sig;
      let html = "";
      if (!active) html += `<option value="">${t("自定义设置（未保存）")}</option>`;
      html += `<optgroup label="${t("内置配方")}">`;
      for (const p of BUILTIN_PRESETS) html += `<option value="${esc(p.id)}">${esc(p.name)}</option>`;
      html += `</optgroup>`;
      if (customPresets.length) {
        html += `<optgroup label="${t("我的配方")}">`;
        for (const p of customPresets) html += `<option value="${esc(p.id)}">${esc(p.name)}</option>`;
        html += `</optgroup>`;
      }
      ui.presetSelect.innerHTML = html;
    }
    ui.presetSelect.value = cur;
    const busy = isBusy();
    ui.presetSelect.disabled = busy;
    ui.presetSaveBtn.disabled = busy;
    ui.presetDeleteBtn.disabled = busy || !active || !!active.builtin;
    ui.presetSaveBtn.classList.toggle("is-dirty", !!(active && !recipeEqual(snapshotRecipe(settings), normalizeRecipe(active.recipe))));
  }

  function applyPreset(id) {
    if (isBusy()) return;
    const preset = findPreset(id);
    if (!preset) { renderPresetSelect(); return; }
    const recipe = normalizeRecipe(preset.recipe);
    const view = settings.view;
    settings = { ...settings, ...recipe, view, activePreset: preset.id };
    if (!settings.suffixEdited) settings.suffix = buildAutoSuffix(settings);
    commitSettings({ rows: true });
    toast(t("已应用配方：{name}", { name: preset.name }), "info", 1900);
  }

  function openPresetForm() {
    if (isBusy() || ui.presetForm.hidden === false) return;
    ui.presetForm.hidden = false;
    ui.presetName.value = "";
    ui.presetName.placeholder = t("配方名称（最多 24 字）");
    try { ui.presetName.focus(); } catch (_) { /* ignore */ }
  }

  function closePresetForm() {
    ui.presetForm.hidden = true;
    ui.presetName.value = "";
  }

  function submitPresetForm(e) {
    if (e) e.preventDefault();
    if (isBusy()) return;
    const name = ui.presetName.value.trim().slice(0, 24);
    if (!name) {
      toast(t("请给配方起一个名字"), "error", 2600);
      try { ui.presetName.focus(); } catch (_) { /* ignore */ }
      return;
    }
    const recipe = snapshotRecipe(settings);
    const existing = customPresets.find((p) => p.name === name);
    const existed = !!existing;
    if (!existed && customPresets.length >= 40) {
      toast(t("自定义配方已达上限（40 个），请先删除不用的配方"), "error", 3200);
      return;
    }
    const preset = existed
      ? { ...existing, recipe }
      : { id: `custom:${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`, name, builtin: false, recipe };
    const prevList = customPresets;
    customPresets = existed
      ? customPresets.map((p) => (p.id === existing.id ? preset : p))
      : [...customPresets, preset];
    if (!savePresets()) {
      customPresets = prevList;
      renderSettings();
      toast(t("保存配方失败：浏览器存储不可用或已满"), "error", 3600);
      return;
    }
    settings.activePreset = preset.id;
    saveSettings();
    closePresetForm();
    renderSettings();
    toast(existed ? t("已更新配方：{name}", { name }) : t("已保存配方：{name}", { name }), "success", 2600);
  }

  function deleteActivePreset() {
    if (isBusy()) return;
    const preset = findPreset(settings.activePreset);
    if (!preset || preset.builtin) return;
    const prevList = customPresets;
    customPresets = customPresets.filter((p) => p.id !== preset.id);
    if (!savePresets()) {
      customPresets = prevList;
      renderSettings();
      toast(t("删除配方失败：浏览器存储不可用或已满"), "error", 3600);
      return;
    }
    settings.activePreset = "";
    saveSettings();
    closePresetForm();
    renderSettings();
    toast(t("已删除配方：{name}", { name: preset.name }), "info", 2400);
  }

  function resetSettingsToDefault() {
    if (isBusy()) return;
    settings = { ...DEFAULTS };
    settings.suffix = buildAutoSuffix(settings);
    commitSettings({ rows: true });
    toast(t("已恢复默认设置"), "info", 2200);
  }

  // ------------------------------------------------------- recent folders
  async function loadRecentDirs() {
    const saved = await idbGetAll("handles");
    const byId = new Map();
    for (const e of saved) {
      if (e && typeof e.id === "string" && e.name && e.handle) byId.set(e.id, { id: e.id, name: e.name, handle: e.handle, lastUsed: Number(e.lastUsed) || 0 });
    }
    for (const e of recentDirs) {
      if (!byId.has(e.id)) byId.set(e.id, e);
    }
    recentDirs = [...byId.values()].sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0)).slice(0, 5);
    renderEmptyModeUI();
  }

  async function addRecentDir(handle) {
    if (!handle) return "";
    const name = handle.name || t("未命名文件夹");
    let id = null;
    for (const e of recentDirs) {
      if (!e || e.name !== name || !e.handle) continue;
      let same = false;
      try {
        if (typeof handle.isSameEntry === "function" && typeof e.handle.isSameEntry === "function") {
          same = await handle.isSameEntry(e.handle);
        } else {
          // Real File System Access handles implement isSameEntry, so distinct
          // same-named folders stay separate. Fall back to the name only for
          // non-FSA handle mocks that cannot tell identity.
          same = e.handle === handle || (!!name && e.name === name);
        }
      } catch (_) {
        same = false;
      }
      if (same) { id = e.id; break; }
    }
    if (!id) id = `dir:${name}:${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`;
    recentDirs = recentDirs.filter((e) => e.id !== id);
    const entry = { id, name, handle, lastUsed: Date.now() };
    recentDirs.unshift(entry);
    if (recentDirs.length > 5) recentDirs.length = 5;
    // Mock handles (tests) are not structured-cloneable; real handles persist fine.
    idbPut("handles", entry, id).catch(() => {});
    renderEmptyModeUI();
    return id;
  }

  function renderRecentUI() {
    const has = recentDirs.length > 0;
    ui.resumeBtn.hidden = !has;
    if (has) ui.resumeName.textContent = recentDirs[0].name;
    ui.resumeBtn.disabled = isBusy() || !supportsFSA;
    const older = recentDirs.slice(1, 5);
    if (!older.length) {
      ui.recentList.hidden = true;
      ui.recentList.innerHTML = "";
    } else {
      ui.recentList.hidden = false;
      ui.recentList.innerHTML = older.map((e) =>
        `<button type="button" class="recent-item" data-recent-id="${esc(e.id)}" title="${t("继续上次文件夹")}">${t("最近：")}<b>${esc(e.name)}</b></button>`
      ).join("");
    }
  }

  function renderEmptyModeUI() {
    const importMode = state.importMode || !supportsFSA;
    ui.emptyTitle.innerHTML = importMode ? t("挑选图片，<br>处理后带走。") : t("先把一个文件夹<br>放到台面上。");
    ui.emptyIntro.textContent = importMode
      ? t("从相册或文件选择图片，全选、设定规则，处理完成后导出 ZIP 或直接分享。原始文件不会被改动。")
      : t("选择图片所在的目录。我们只读取其中的图片，处理结果写回同目录或子文件夹——全程在本机浏览器内完成。");
    ui.emptyNotes.innerHTML = importMode
      ? t("<li>适合手机 / 平板 / 无法写入目录的浏览器</li><li>图片只在本机处理，不会上传；缩略图、预览、图片信息、EXIF 与高清瓦片缓存保存在浏览器本地，可随时清除</li><li>可导出 ZIP，或通过系统分享面板发送</li>")
      : t("<li>需要桌面版 Chrome / Edge（支持目录读写）</li><li>图片只在本机处理，不会上传；缩略图、预览、图片信息、EXIF 与高清瓦片缓存保存在浏览器本地，可随时清除</li><li>支持 JPG · PNG · WebP · BMP · GIF · TIFF</li>");
    ui.dirModeActions.hidden = importMode;
    ui.importModeActions.hidden = !importMode;
    ui.dirModeBtn.hidden = !supportsFSA;
    ui.importModeBtn.hidden = importMode || !supportsFSA;
    ui.emptyNotes.hidden = importMode;
    if (!supportsFSA) {
      ui.compatWarning.hidden = false;
      if (ui.compatTitle) ui.compatTitle.textContent = t("当前浏览器不支持目录写入。");
      ui.compatText.textContent = t("已切换为“导入 → 处理 → 导出”模式：从相册或文件选择图片，导出为 ZIP 下载或分享，不写回原目录。");
    } else if (importMode) {
      ui.compatWarning.hidden = false;
      if (ui.compatTitle) ui.compatTitle.textContent = t("当前为导入模式。");
      ui.compatText.textContent = t("从相册或文件选择图片，导出为 ZIP 下载或分享，不写回原目录。");
    } else {
      ui.compatWarning.hidden = true;
    }
    const busy = isBusy();
    ui.pickBtn.disabled = busy || !supportsFSA || wasmFailed;
    ui.importPickBtn.disabled = busy || wasmFailed;
    ui.importModeBtn.disabled = busy;
    ui.dirModeBtn.disabled = busy;
    renderRecentUI();
    syncMobileBar();
  }

  function setImportMode(on) {
    if (isBusy()) return;
    const next = supportsFSA ? !!on : true;
    if (state.importMode === next) return;
    state.importMode = next;
    // Switching modes abandons the current folder/import batch: invalidate any
    // in-flight scan and clear stale items so the other mode never inherits
    // items it has no directory handle (or import batch) for.
    state.scanSeq++;
    state.dirHandle = null;
    state.dirName = "";
    state.dirKey = "";
    state.importKey = "";
    setItems([]);
    state.activeId = null;
    state.status = "empty";
    state.cancelRequested = false;
    scanUi.cancel();
    releaseThumbs();
    closeLightbox();
    clearPreview();
    renderExifPanel(null);
    hideProgress();
    ui.summaryBanner.hidden = true;
    ui.summaryActions.hidden = true;
    ui.folderName.textContent = t("尚未选择");
    ui.folderName.classList.add("is-empty");
    ui.rescanBtn.hidden = true;
    ui.changeFolderBtn.hidden = true;
    applyView({ animate: false });
    ui.viewSeg.hidden = true;
    ui.emptyState.hidden = false;
    renderEmptyModeUI();
    renderSettings();
    refreshStats();
  }

  // ------------------------------------------------------------- toasts
  function toast(message, type = "info", duration = 3400) {
    while (ui.toasts.children.length >= 4) ui.toasts.firstElementChild.remove();
    const node = document.createElement("div");
    node.className = `toast toast-${type}`;
    const dot = document.createElement("span");
    dot.className = "toast-dot";
    dot.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.textContent = message;
    node.append(dot, text);
    ui.toasts.appendChild(node);
    requestAnimationFrame(() => node.classList.add("show"));
    let timer = setTimeout(remove, duration);
    function remove() {
      clearTimeout(timer);
      node.classList.remove("show");
      setTimeout(() => node.remove(), 300);
    }
    node.addEventListener("click", remove);
  }

  // ----------------------------------------------------- dimensions/format
  function computeDims(w, h, s) {
    let nw = w, nh = h;
    const noUp = s.noUpscale;
    if (s.mode === "short_edge" || s.mode === "long_edge") {
      const edge = s.mode === "short_edge" ? Math.min(w, h) : Math.max(w, h);
      const target = s.mode === "short_edge" ? s.shortEdge : s.longEdge;
      if (target > 0 && (target < edge || !noUp)) {
        const k = target / edge;
        nw = w * k; nh = h * k;
      }
    } else if (s.mode === "fit") {
      const bw = s.fitW >= 1 ? s.fitW : 0;
      const bh = s.fitH >= 1 ? s.fitH : 0;
      const sx = bw > 0 ? bw / w : Infinity;
      const sy = bh > 0 ? bh / h : Infinity;
      const k = Math.min(sx, sy);
      if (Number.isFinite(k) && k > 0 && (k < 1 || !noUp)) { nw = w * k; nh = h * k; }
    } else if (s.mode === "percent") {
      const k = s.percent / 100;
      if (k > 0 && (k < 1 || !noUp)) { nw = w * k; nh = h * k; }
    }
    return {
      w: Math.max(1, Math.max(1, Math.round(nw)) || 1),
      h: Math.max(1, Math.max(1, Math.round(nh)) || 1),
    };
  }

  function validateSettings() {
    const s = settings;
    if (s.mode === "short_edge") {
      if (!(s.shortEdge >= 1)) return t("请输入大于 0 的短边像素");
      if (s.shortEdge > 100000) return t("目标像素过大");
    } else if (s.mode === "long_edge") {
      if (!(s.longEdge >= 1)) return t("请输入大于 0 的长边像素");
      if (s.longEdge > 100000) return t("目标像素过大");
    } else if (s.mode === "fit") {
      if (!(s.fitW >= 1) && !(s.fitH >= 1)) return t("限定框至少填写宽度或高度");
      if (s.fitW > 100000 || s.fitH > 100000) return t("限定框数值过大");
    } else if (s.mode === "percent") {
      if (!(s.percent > 0)) return t("请输入大于 0 的缩放比例");
      if (s.percent > 1000) return t("缩放比例不能超过 1000%");
    }
    if (s.outputMode === "subfolder" && !sanitizeSubfolder(s.subfolder)) {
      return t("请输入有效的子文件夹名称");
    }
    return null;
  }

  // --------------------------------------------------- settings UI helpers
  function syncEdgeChips() {
    const mode = settings.mode === "long_edge" ? "long_edge" : "short_edge";
    if (renderedChipMode !== mode) {
      ui.edgeChips.innerHTML = EDGE_CHIPS[mode]
        .map((v) => `<button type="button" data-val="${v}">${v}</button>`)
        .join("");
      renderedChipMode = mode;
    }
    const cur = mode === "long_edge" ? settings.longEdge : settings.shortEdge;
    for (const b of ui.edgeChips.querySelectorAll("button")) {
      b.classList.toggle("is-current", cur >= 1 && Math.round(cur) === Number(b.dataset.val));
    }
  }

  function setValueIfIdle(input, value) {
    if (document.activeElement === input) return;
    input.value = value;
  }

  function heroTexts() {
    const s = settings;
    let line = "";
    if (s.mode === "short_edge") line = s.shortEdge >= 1 ? t("短边 {n} px", { n: fmtNum(s.shortEdge) }) : t("短边 —");
    else if (s.mode === "long_edge") line = s.longEdge >= 1 ? t("长边 {n} px", { n: fmtNum(s.longEdge) }) : t("长边 —");
    else if (s.mode === "fit") {
      const parts = [];
      if (s.fitW >= 1) parts.push(fmtNum(s.fitW));
      if (s.fitH >= 1) parts.push(fmtNum(s.fitH));
      line = parts.length ? t("限定框 {n} px", { n: parts.join(" × ") }) : t("限定框 —");
    } else if (s.mode === "percent") line = s.percent > 0 ? t("等比缩放 {n}%", { n: fmtNum(s.percent) }) : t("百分比 —");
    else line = t("不缩放 · 仅清理");

    const fmt = s.format === "keep" ? t("保持原格式") : s.format === "jpeg" ? "JPEG" : s.format === "png" ? t("PNG 无损") : "WebP";
    const q = s.format === "png" ? "" : t("质量 {q} · ", { q: s.quality });
    const suffix = sanitizeSuffix(s.suffix);
    const out = s.outputMode === "subfolder"
      ? t("子文件夹 {sub}/{suffix}", { sub: sanitizeSubfolder(s.subfolder) || "—", suffix })
      : t("同目录 {suffix}", { suffix: suffix || t("（不加后缀）") });
    const eng = s.engine === "wasm" ? "WASM" : t("自动引擎");
    return { line, sub: `${fmt} · ${q}${out} · ${eng}` };
  }

  function recipeCompact(s) {
    let r = "";
    if (s.mode === "short_edge") r = t("短边 {n}px", { n: fmtNum(s.shortEdge) });
    else if (s.mode === "long_edge") r = t("长边 {n}px", { n: fmtNum(s.longEdge) });
    else if (s.mode === "fit") {
      const w = s.fitW >= 1 ? fmtNum(s.fitW) : "*";
      const h = s.fitH >= 1 ? fmtNum(s.fitH) : "*";
      r = t("限定框 {w}×{h}", { w, h });
    } else if (s.mode === "percent") r = t("缩放 {n}%", { n: fmtNum(s.percent) });
    else r = t("不缩放");
    const f = s.format === "keep" ? t("保持原格式") : fmtLabel(s.format);
    const out = state.importMode ? t("ZIP 导出") : (s.outputMode === "subfolder" ? t("子文件夹") : t("同目录"));
    return `${r} · ${f} · ${out}`;
  }

  function exportableDoneCount() {
    return state.items.filter((i) => i.status === "done" && i.result && i.result.blob).length;
  }

  function syncMobileBar() {
    if (!ui.mobileBar) return;
    const mobile = isMobileViewport();
    ui.mobileBar.hidden = !mobile;
    if (!mobile) return;
    const n = state.selCount || 0;
    const done = exportableDoneCount();
    ui.mobileStartBtn.disabled = ui.startBtn.disabled;
    ui.mobileStartCount.textContent = String(n);
    ui.mobileSettingsBtn.disabled = false;
    ui.mobileInfoBtn.disabled = state.activeId == null;
    const showExport = state.importMode && done > 0;
    ui.mobileExportBtn.hidden = !showExport;
    ui.mobileExportCount.textContent = String(done);
  }

  function updateActionUI() {
    const n = state.selCount || 0;
    const busy = isBusy();
    const err = validateSettings();
    ui.startCount.textContent = t("{n} 张", { n });
    ui.startLabel.textContent = state.status === "processing"
      ? (state.cancelRequested ? t("正在停止…") : t("正在处理…"))
      : state.status === "starting" ? t("准备中…")
      : state.status === "scanning" ? t("正在扫描…") : (state.importMode ? t("开始处理并准备导出") : t("开始处理"));

    let summary = "", isErr = false;
    if (wasmFailed) { summary = t("处理核心初始化失败"); isErr = true; }
    else if (!state.importMode && !supportsFSA) { summary = t("浏览器不支持目录写入"); isErr = true; }
    else if (state.importMode && !state.items.length) summary = t("选择图片导入后开始");
    else if (!state.importMode && !state.dirHandle) summary = t("选择文件夹后开始");
    else if (state.status === "scanning") summary = t("正在扫描并读取图片信息…");
    else if (state.status === "starting") summary = state.importMode ? t("正在准备处理…") : t("正在请求写入权限…");
    else if (state.status === "processing") summary = state.importMode ? t("正在处理并生成导出结果…") : t("正在写入输出文件…");
    else if (err) { summary = err; isErr = true; }
    else if (!n) summary = state.items.length ? t("请勾选至少一张可处理的图片") : (state.importMode ? t("请选择图片导入") : t("文件夹内没有支持的图片"));
    else summary = t("已选 {n} 张 · {recipe}", { n, recipe: recipeCompact(settings) });

    ui.actionSummary.textContent = summary;
    ui.actionSummary.classList.toggle("is-error", isErr);
    const noSource = state.importMode ? false : !state.dirHandle;
    ui.startBtn.disabled = busy || wasmFailed || noSource || !n || !!err || state.status !== "ready";
    const cancellable = state.status === "processing" || state.status === "scanning";
    ui.cancelBtn.hidden = state.status !== "processing";
    ui.cancelBtn.disabled = state.cancelRequested;
    ui.cancelBtnMain.hidden = !cancellable;
    ui.cancelBtnMain.disabled = state.cancelRequested;
    syncMobileBar();
    syncExportEntry();
  }

  // Bulk checkbox sync, throttled for continuous settings input. Only the
  // visible view's checkboxes are touched (the hidden container keeps its own
  // state and is rebuilt when the user switches back).
  function syncSelectableCheckboxes(busy) {
    if (!state.items.length) return;
    const rowsWrap = ui.fileRows;
    const gridWrap = ui.thumbGrid;
    const inList = rowsWrap && !rowsWrap.hidden && ui.tableWrap && !ui.tableWrap.hidden;
    const inGrid = gridWrap && !gridWrap.hidden;
    if (inList) {
      for (const cb of rowsWrap.querySelectorAll('input[data-role="select"]')) {
        const tr = cb.closest("tr");
        const item = tr ? itemById(Number(tr.dataset.id)) : null;
        const dis = busy || !item || !item.selectable;
        if (cb.disabled !== dis) cb.disabled = dis;
      }
    }
    if (inGrid) {
      for (const cb of gridWrap.querySelectorAll('input[data-role="select"]')) {
        const card = cb.closest(".thumb-card");
        const item = card ? itemById(Number(card.dataset.id)) : null;
        const on = !!(item && item.selected);
        const dis = busy || !item || !item.selectable;
        if (cb.checked !== on) cb.checked = on;
        if (cb.disabled !== dis) cb.disabled = dis;
      }
    }
  }

  function renderSettings() {
    const s = settings;
    const busy = isBusy();

    for (const b of ui.modeSeg.querySelectorAll("button")) {
      const on = b.dataset.mode === s.mode;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
      b.disabled = busy;
    }
    for (const f of document.querySelectorAll(".mode-fields [data-mode]")) {
      const modes = f.dataset.mode.split(/\s+/);
      f.hidden = !modes.includes(s.mode);
    }
    ui.edgeLabel.textContent = s.mode === "long_edge" ? t("长边目标") : t("短边目标");
    const edgeTarget = s.mode === "long_edge" ? s.longEdge : s.shortEdge;
    setValueIfIdle(ui.edgeValue, edgeTarget >= 1 ? fmtNum(edgeTarget) : "");
    ui.edgeValue.disabled = busy;
    setValueIfIdle(ui.fitW, s.fitW >= 1 ? fmtNum(s.fitW) : "");
    setValueIfIdle(ui.fitH, s.fitH >= 1 ? fmtNum(s.fitH) : "");
    ui.fitW.disabled = busy;
    ui.fitH.disabled = busy;
    setValueIfIdle(ui.percentValue, s.percent > 0 ? fmtNum(s.percent) : "");
    ui.percentValue.disabled = busy;
    syncEdgeChips();
    for (const b of ui.edgeChips.querySelectorAll("button")) b.disabled = busy;
    for (const b of ui.percentChips.querySelectorAll("button")) {
      b.classList.toggle("is-current", s.percent > 0 && Number(b.dataset.val) === s.percent);
      b.disabled = busy;
    }
    ui.noUpscale.checked = s.noUpscale;
    ui.noUpscale.disabled = busy;

    const ex = computeDims(4000, 3000, s);
    ui.dimExampleOut.textContent = `${ex.w} × ${ex.h}`;

    for (const b of ui.formatSeg.querySelectorAll("button")) {
      const on = b.dataset.format === s.format;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
      b.disabled = busy;
    }
    const pngMode = s.format === "png";
    ui.qualityRow.classList.toggle("is-disabled", pngMode);
    ui.qualityRange.value = String(s.quality);
    ui.qualityRange.disabled = busy || pngMode;
    ui.qualityOut.textContent = String(s.quality);
    ui.qualityNote.textContent = pngMode
      ? t("PNG 为无损格式，编码质量不生效。")
      : s.format === "keep"
        ? t("保持原格式：JPEG / WebP 使用此质量；PNG 无损。")
        : t("{fmt} 使用此质量；PNG 始终无损。", { fmt: s.format === "jpeg" ? "JPEG" : "WebP" });
    ui.pngRow.hidden = !(s.format === "keep" || s.format === "png");
    ui.pngCompression.value = s.pngCompression;
    ui.pngCompression.disabled = busy;

    ui.bgRow.hidden = !(s.format === "keep" || s.format === "jpeg");
    ui.bgColor.value = s.background;
    ui.bgColor.disabled = busy;
    ui.bgHex.textContent = s.background.toUpperCase();

    for (const b of ui.engineSeg.querySelectorAll("button")) {
      const on = b.dataset.engine === s.engine;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
      b.disabled = busy;
    }
    if (s.engine === "wasm") {
      ui.engineHint.textContent = t("WASM Lanczos3 · 精细缩放");
      ui.engineNote.textContent = t("全部使用 Rust/WASM 精细缩放（Lanczos3），速度较慢但输出最稳定，不依赖浏览器原生编解码。");
    } else {
      ui.engineHint.textContent = t("原生优先 · 失败回退 WASM");
      ui.engineNote.textContent = t("自动模式优先调用浏览器原生编解码（更快、更省内存），TIFF 或原生失败时自动回退到 WASM Lanczos3。");
    }

    for (const r of ui.outputSeg.querySelectorAll('input[name="outputMode"]')) {
      r.checked = r.value === s.outputMode;
      r.disabled = busy || state.importMode;
    }
    ui.outputSeg.classList.toggle("is-disabled", state.importMode);
    ui.subfolderRow.hidden = s.outputMode !== "subfolder" || state.importMode;
    setValueIfIdle(ui.subfolderName, s.subfolder);
    ui.subfolderName.disabled = busy;
    setValueIfIdle(ui.suffixInput, s.suffix);
    ui.suffixInput.disabled = busy;
    ui.suffixReset.disabled = busy;
    ui.recursiveToggle.checked = s.recursive;
    ui.recursiveToggle.disabled = busy || state.importMode;
    ui.recursiveToggle.closest(".toggle").classList.toggle("is-disabled", state.importMode);

    const hero = heroTexts();
    ui.heroRecipe.textContent = hero.line;
    ui.heroRecipeSub.textContent = hero.sub;
    let ratio = 0.75;
    if (s.mode === "short_edge") ratio = s.shortEdge > 0 ? s.shortEdge / 2500 : 0.1;
    else if (s.mode === "long_edge") ratio = s.longEdge > 0 ? s.longEdge / 4000 : 0.1;
    else if (s.mode === "fit") ratio = Math.max(s.fitW, s.fitH) > 0 ? Math.max(s.fitW, s.fitH) / 5000 : 0.1;
    else if (s.mode === "percent") ratio = s.percent > 0 ? s.percent / 100 : 0.1;
    else ratio = 1;
    ratio = Math.max(0.06, Math.min(0.94, ratio));
    if (ui.rulerMark) ui.rulerMark.style.right = `${((1 - ratio) * 100).toFixed(1)}%`;

    ui.resetBtn.disabled = busy;
    ui.rescanBtn.disabled = busy || (!state.dirHandle && !state.importMode);
    ui.changeFolderBtn.disabled = busy || (!state.dirHandle && !state.importMode);
    if (state.importMode) {
      ui.changeFolderBtn.textContent = t("重新导入");
    } else {
      ui.changeFolderBtn.textContent = t("更换文件夹");
    }
    ui.changeFolderBtn.hidden = state.status === "empty" && !state.items.length && state.importMode;
    ui.pickBtn.disabled = busy || !supportsFSA || wasmFailed;
    ui.importPickBtn.disabled = busy || wasmFailed;
    syncSelectableCheckboxes(busy);
    renderPresetSelect();
    updateSaveIndicator();
    updateCacheUI();
    syncViewSeg();
    updateActionUI();
  }

  // ------------------------------------------------------------- state resets
  function hideSummary() {
    ui.summaryBanner.hidden = true;
    syncExportEntry();
  }

  function showSummary(stamp, text, opts = {}) {
    lastSummary = { stamp, text, opts: { ...opts } };
    ui.summaryStamp.textContent = stamp;
    ui.summaryText.innerHTML = text;
    const showActions = !!opts.actions && exportableDoneCount() > 0;
    ui.summaryActions.hidden = !showActions;
    if (ui.shareZipBtn) {
      let canShare = false;
      try { canShare = canShareZipFiles(); } catch (_) { canShare = false; }
      ui.shareZipBtn.hidden = !showActions || !canShare;
    }
    ui.summaryBanner.hidden = false;
    syncExportEntry();
  }

  function restoreSummary() {
    if (!state.importMode || exportableDoneCount() <= 0) return;
    if (lastSummary) showSummary(lastSummary.stamp, lastSummary.text, lastSummary.opts);
    else showSummary(
      t("可导出"),
      t("成功处理 <b>{ok}</b> 张图片。{tail}", {
        ok: exportableDoneCount(),
        tail: t("点击「下载 ZIP」保存到本机，或使用系统分享。"),
      }),
      { actions: true }
    );
    updateSummaryActions();
  }

  // Desktop import mode otherwise loses its only export entry once the user
  // closes the summary banner.
  function syncExportEntry() {
    if (!ui.exportAgainBtn) return;
    const canExport = state.importMode && exportableDoneCount() > 0;
    const bannerHidden = ui.summaryBanner.hidden || ui.summaryActions.hidden;
    ui.exportAgainBtn.hidden = !(canExport && bannerHidden);
    ui.exportAgainBtn.disabled = zipBusy || isBusy();
  }

  function resetRunStates() {
    let changed = false;
    for (const it of state.items) {
      if (it.status === "done" || it.status === "failed") {
        it.status = "idle";
        it.result = null;
        it.resultBlob = null;
        it.error = null;
        changed = true;
      }
    }
    if (changed) {
      preparedShare = null;
      lastSummary = null;
    }
    if (!ui.summaryBanner.hidden) { ui.summaryBanner.hidden = true; changed = true; }
    if (changed) syncExportEntry();
    return changed;
  }

  // Only these fields change the inspector preview. Quality, PNG compression,
  // suffix, output location and engine do not — re-rendering for them decoded
  // and re-encoded the whole preview for no reason while dragging sliders.
  function previewSignature(s = settings) {
    return [s.mode, s.shortEdge, s.longEdge, s.fitW, s.fitH, s.percent, s.format,
      s.background, s.noUpscale].join("|");
  }

  function syncLiveSettingsUI() {
    if (!settings.suffixEdited) settings.suffix = buildAutoSuffix(settings);
    if (ui.suffixInput && document.activeElement !== ui.suffixInput && ui.suffixInput.value !== settings.suffix) {
      ui.suffixInput.value = settings.suffix;
    }
    if (ui.qualityOut) ui.qualityOut.textContent = String(settings.quality);
    if (ui.bgHex) ui.bgHex.textContent = settings.background.toUpperCase();
    if (ui.dimExampleOut) {
      const ex = computeDims(4000, 3000, settings);
      ui.dimExampleOut.textContent = `${ex.w} × ${ex.h}`;
    }
    const hero = heroTexts();
    if (ui.heroRecipe) ui.heroRecipe.textContent = hero.line;
    if (ui.heroRecipeSub) ui.heroRecipeSub.textContent = hero.sub;
    updateSaveIndicator();
    const active = findPreset(settings.activePreset);
    if (ui.presetSaveBtn) {
      ui.presetSaveBtn.classList.toggle("is-dirty", !!(active && !recipeEqual(snapshotRecipe(settings), normalizeRecipe(active.recipe))));
    }
  }

  // Continuous input events (sliders, typing) only update the settings object
  // and lightweight feedback immediately; the expensive work (localStorage
  // write, full renderSettings, grid/table rebuild, preview refresh) is
  // coalesced to one trailing call.
  function scheduleSettingsCommit({ rows = false } = {}) {
    if (!settings.suffixEdited) settings.suffix = buildAutoSuffix(settings);
    const hadRun = resetRunStates();
    if (hadRun) rows = true;
    syncLiveSettingsUI();
    if (!settingsCommitPending) settingsCommitPending = { rows: false };
    if (rows) settingsCommitPending.rows = true;
    if (settingsCommitTimer) clearTimeout(settingsCommitTimer);
    settingsCommitTimer = setTimeout(() => {
      settingsCommitTimer = 0;
      flushSettingsCommit();
    }, 180);
  }

  function flushSettingsCommit() {
    if (settingsCommitTimer) { clearTimeout(settingsCommitTimer); settingsCommitTimer = 0; }
    const pending = settingsCommitPending;
    settingsCommitPending = null;
    if (!pending) return;
    commitSettingsNow({ rows: pending.rows });
  }

  function commitSettingsNow({ rows = false } = {}) {
    if (!settings.suffixEdited) settings.suffix = buildAutoSuffix(settings);
    const hadRun = resetRunStates();
    if (hadRun) rows = true;
    saveSettings();
    renderSettings();
    if (rows) {
      // Preserve the scroll position of the active view so dragging a setting
      // does not jump the user back to the top of a large folder.
      const scroller = settings.view === "list" ? ui.tableWrap : ui.gridWrap;
      const top = scroller ? scroller.scrollTop : 0;
      applyView({ animate: false });
      if (scroller) scroller.scrollTop = top;
    }
    refreshStats();
    const sig = previewSignature();
    if (sig !== lastPreviewSig) {
      renderPreviewDebounced(150);
    } else if (state.activeId != null) {
      const item = itemById(state.activeId);
      if (item) {
        renderPreviewInfo(item);
        renderExifPanel(item);
      }
    }
    if (lb.open) refreshLightboxMeta();
  }

  function commitSettings({ rows = false } = {}) {
    if (settingsCommitTimer) { clearTimeout(settingsCommitTimer); settingsCommitTimer = 0; }
    if (settingsCommitPending) {
      if (settingsCommitPending.rows) rows = true;
      settingsCommitPending = null;
    }
    commitSettingsNow({ rows });
  }

  // ------------------------------------------------------------- stats/selection
  function applySelectAllState(selectableCount, selectedCount) {
    ui.selectAll.disabled = isBusy() || selectableCount === 0;
    ui.selectAll.checked = selectableCount > 0 && selectedCount === selectableCount;
    ui.selectAll.indeterminate = selectedCount > 0 && selectedCount < selectableCount;
  }

  function refreshStats() {
    let selectable = 0, selCount = 0, bytes = 0;
    for (const i of state.items) {
      if (!i.selectable) continue;
      selectable++;
      if (i.selected) { selCount++; bytes += i.size || 0; }
    }
    state.selCount = selCount;
    state.selBytes = bytes;
    ui.statTotal.textContent = String(state.items.length);
    ui.statSelected.textContent = String(selCount);
    ui.statSize.textContent = formatBytes(bytes);
    applySelectAllState(selectable, selCount);
    updateActionUI();
    if (lb.open) updateLightboxSelectBtn();
  }

  function syncSelectAll() {
    let selectable = 0, selCount = 0;
    for (const i of state.items) {
      if (!i.selectable) continue;
      selectable++;
      if (i.selected) selCount++;
    }
    applySelectAllState(selectable, selCount);
  }

  // ------------------------------------------------------------- table render
  function setItems(list) {
    preparedShare = null;
    state.items = list || [];
    itemMap = new Map(state.items.map((it) => [it.id, it]));
  }

  function itemById(id) {
    return itemMap.get(id) || null;
  }

  function rowEl(id) {
    return ui.fileRows.querySelector(`tr[data-id="${id}"]`);
  }

  function cardEl(id) {
    return ui.thumbGrid.querySelector(`.thumb-card[data-id="${id}"]`);
  }

  function rowHtml(item, index) {
    const busy = isBusy();
    const meta = item.meta;
    const classes = [];
    if (item.selected) classes.push("is-selected");
    if (item.id === state.activeId) classes.push("is-active");
    if (item.status === "working") classes.push("is-working");
    if (item.status === "error") classes.push("is-unreadable");

    const inFmt = meta ? meta.format : guessFormat(item.name);
    const chipCls = esc(meta || item.status !== "error" ? safeFormatClass(inFmt) : "fmt-error");
    const chipText = item.status === "error" ? "ERR" : (fmtLabel(inFmt) || "?");
    const rel = item.dirRel.length ? item.dirRel.join("/") + " / " : t("根目录");
    const orient = meta && meta.orientation && meta.orientation !== 1 ? t(" · EXIF 方向 {n}", { n: meta.orientation }) : "";
    const fileSub = item.status === "error" ? `${rel}` : `${rel}${orient}`;
    const fileName = `<div class="file-main"><div class="file-name" title="${esc(item.relPath)}">${esc(item.name)}</div><span class="fmt-chip ${chipCls}">${esc(chipText)}</span></div>`;
    const fileSubEl = `<div class="file-sub">${esc(fileSub)}</div>`;

    let origHtml = `<div class="dims">—</div>`;
    if (meta) {
      const mp = (meta.pixels / 1e6).toFixed(1);
      origHtml = `<div class="dims">${esc(meta.width)} × ${esc(meta.height)}<small>${esc(mp)} MP</small></div>`;
    } else if (item.status === "inspecting") {
      origHtml = `<div class="dims">—<small>${t("读取中")}</small></div>`;
    }

    let outHtml = `<div class="dims out">—</div>`;
    if (meta) {
      const pred = computeDims(meta.width, meta.height, settings);
      const predFmt = resolveOutFormat(meta.format, settings.format);
      const done = item.status === "done" && item.result ? item.result.meta : null;
      // Worker replies are treated as untrusted input: coerce numeric
      // dimensions and whitelist the format before interpolating.
      const ow = done ? Number(done.width_out) || 0 : pred.w;
      const oh = done ? Number(done.height_out) || 0 : pred.h;
      const ofmt = done ? (FORMAT_LABEL[String(done.format_out)] ? String(done.format_out) : predFmt) : predFmt;
      const changed = ow !== meta.width || oh !== meta.height;
      const pct = meta.width > 0 ? Math.round((ow / meta.width) * 100) : 100;
      const small = `${fmtLabel(ofmt)} · ${changed ? pct + "%" : t("原尺寸")}`;
      outHtml = `<div class="dims out${changed ? " is-changed" : ""}">${esc(ow)} × ${esc(oh)}<small>${esc(small)}</small></div>`;
    }

    let sizeHtml = `<span class="size-main">${item.size ? formatBytes(item.size) : "—"}</span>`;
    if (item.status === "done" && item.result) {
      sizeHtml += `<span class="size-out">→ ${formatBytes(item.result.sizeOut)}</span>`;
    }

    let badge = "", sub = "", subErr = false, subTitle = "";
    switch (item.status) {
      case "inspecting":
        badge = `<span class="status status-idle"><i class="spinner"></i>${t("读取中")}</span>`;
        break;
      case "idle":
        badge = `<span class="status status-idle">${t("待处理")}</span>`;
        break;
      case "working":
        badge = `<span class="status status-working"><i class="spinner"></i>${t("处理中")}</span>`;
        sub = item.engineHintText || t("正在缩放并写入…");
        break;
      case "done":
        badge = `<span class="status status-done">${t("已完成")}</span>`;
        sub = item.result ? item.result.name : "";
        subTitle = sub;
        break;
      case "failed":
        badge = `<span class="status status-failed">${t("失败")}</span>`;
        sub = item.error || t("处理失败");
        subTitle = sub;
        subErr = true;
        break;
      case "error":
        badge = `<span class="status status-error">${t("无法读取")}</span>`;
        sub = item.error || "";
        subTitle = sub;
        subErr = true;
        break;
      default:
        badge = `<span class="status status-idle">${t("待处理")}</span>`;
    }
    const subHtml = sub ? `<span class="status-sub${subErr ? " is-error" : ""}" title="${esc(subTitle)}">${esc(sub)}</span>` : "";

    const cbDisabled = busy || !item.selectable;
    const aria = esc(t("选择 {name}", { name: item.name }));
    const style = index < 24 ? ` style="--i:${index}"` : "";
    return `<tr data-id="${item.id}" class="${classes.join(" ")}" tabindex="0"${style}>` +
      `<td class="col-check"><label class="check"><input type="checkbox" data-role="select" ${item.selected ? "checked" : ""} ${cbDisabled ? "disabled" : ""} aria-label="${aria}"><span></span></label></td>` +
      `<td class="col-file">${fileName}${fileSubEl}</td>` +
      `<td class="col-dims">${origHtml}</td>` +
      `<td class="col-dims">${outHtml}</td>` +
      `<td class="col-size">${sizeHtml}</td>` +
      `<td class="col-status">${badge}${subHtml}</td>` +
      `</tr>`;
  }

  function renderRows({ animate = false } = {}) {
    ui.fileRows.classList.toggle("no-row-anim", !animate);
    ui.fileRows.innerHTML = state.items.map((item, i) => rowHtml(item, i)).join("");
    syncSelectAll();
  }

  // ------------------------------------------------------------- thumbnail grid
  function thumbStatusHtml(item) {
    switch (item.status) {
      case "inspecting": return `<span class="status status-idle"><i class="spinner"></i>${t("读取中")}</span>`;
      case "working": return `<span class="status status-working"><i class="spinner"></i>${t("处理中")}</span>`;
      case "done": return `<span class="status status-done">${t("已完成")}</span>`;
      case "failed": return `<span class="status status-failed">${t("失败")}</span>`;
      case "error": return `<span class="status status-error">${t("无法读取")}</span>`;
      default: return "";
    }
  }

  function thumbMetaErrorText(item) {
    if (!item || (item.status !== "error" && item.status !== "failed")) return "";
    return item.error || (item.status === "error" ? t("无法读取图片信息") : t("处理失败"));
  }

  function thumbPhHtml(item) {
    if (item.status === "error") {
      const msg = item.error || t("无法读取图片信息");
      return `<em>${t("无法读取")}</em><small class="thumb-error">${esc(msg)}</small>`;
    }
    if (!item.meta) return `<i class="spinner"></i>`;
    const label = fmtLabel(item.meta.format) || "IMG";
    if (item.thumbState === "failed") return `<b>${esc(label)}</b><small>${t("无预览")}</small>`;
    return `<b>${esc(label)}</b><small><i class="spinner"></i>${t("显影中")}</small>`;
  }

  function thumbDimsText(item) {
    const meta = item.meta;
    if (item.status === "error") return t("无法读取");
    if (!meta) return t("读取中…");
    const pred = computeDims(meta.width, meta.height, settings);
    const done = item.status === "done" && item.result ? item.result.meta : null;
    const ow = done ? done.width_out : pred.w;
    const oh = done ? done.height_out : pred.h;
    return `${meta.width}×${meta.height} → ${ow}×${oh}`;
  }

  function thumbSizeText(item) {
    const base = item.size ? formatBytes(item.size) : "—";
    if (item.status === "done" && item.result) return `${base} → ${formatBytes(item.result.sizeOut)}`;
    return base;
  }

  function safeFormatClass(fmt) {
    // Only A-Za-z0-9_- can reach the class attribute (defends against
    // tampered IndexedDB metadata injecting extra attributes).
    return /^[A-Za-z0-9_-]+$/.test(String(fmt || "")) ? `fmt-${fmt}` : "fmt-unknown";
  }

  function thumbHtml(item, index) {
    const busy = isBusy();
    const meta = item.meta;
    const classes = ["thumb-card"];
    if (item.selected) classes.push("is-selected");
    if (item.id === state.activeId) classes.push("is-active");
    if (item.status === "working") classes.push("is-working");
    if (item.status === "error") classes.push("is-unreadable");

    const inFmt = meta ? meta.format : guessFormat(item.name);
    const chipCls = esc(meta || item.status !== "error" ? safeFormatClass(inFmt) : "fmt-error");
    const chipText = item.status === "error" ? "ERR" : (fmtLabel(inFmt) || "?");
    const cbDisabled = busy || !item.selectable;
    const aria = esc(t("选择 {name}", { name: item.name }));
    const hasThumb = !!item.thumbUrl;
    const statusHtml = thumbStatusHtml(item);
    const errText = thumbMetaErrorText(item);
    const num = String(index + 1).padStart(2, "0");
    const style = index < 40 ? ` style="--i:${index}"` : "";
    return `<article class="${classes.join(" ")}" data-id="${item.id}" tabindex="0"${style}>` +
      `<div class="thumb-frame">` +
        `<div class="thumb-ph"${hasThumb ? " hidden" : ""}>${thumbPhHtml(item)}</div>` +
        `<img class="thumb-img${hasThumb ? " is-revealing" : ""}" alt="" draggable="false"${hasThumb ? ` src="${esc(item.thumbUrl)}"` : " hidden"}>` +
        `<label class="check thumb-check"><input type="checkbox" data-role="select" ${item.selected ? "checked" : ""} ${cbDisabled ? "disabled" : ""} aria-label="${aria}"><span></span></label>` +
        `<span class="fmt-chip thumb-fmt ${chipCls}">${esc(chipText)}</span>` +
        `<span class="thumb-no">${num}</span>` +
        `<div class="thumb-status"${statusHtml ? "" : " hidden"}>${statusHtml}</div>` +
      `</div>` +
      `<div class="thumb-meta">` +
        `<div class="thumb-name" title="${esc(item.relPath)}">${esc(item.name)}</div>` +
        `<div class="thumb-sub"><span class="thumb-dims">${esc(thumbDimsText(item))}</span><span class="thumb-size">${esc(thumbSizeText(item))}</span></div>` +
        (errText ? `<div class="thumb-error-line" title="${esc(errText)}">${esc(errText)}</div>` : "") +
      `</div>` +
    `</article>`;
  }

  function patchCard(item) {
    const card = cardEl(item.id);
    if (!card) return;
    const busy = isBusy();
    card.classList.toggle("is-selected", !!item.selected);
    card.classList.toggle("is-active", item.id === state.activeId);
    card.classList.toggle("is-working", item.status === "working");
    card.classList.toggle("is-unreadable", item.status === "error");

    const cb = card.querySelector('input[data-role="select"]');
    if (cb) { cb.checked = !!item.selected; cb.disabled = busy || !item.selectable; }

    const meta = item.meta;
    const inFmt = meta ? meta.format : guessFormat(item.name);
    const chip = card.querySelector(".thumb-fmt");
    if (chip) {
      chip.className = `fmt-chip thumb-fmt ${meta || item.status !== "error" ? safeFormatClass(inFmt) : "fmt-error"}`;
      chip.textContent = item.status === "error" ? "ERR" : (fmtLabel(inFmt) || "?");
    }
    const dims = card.querySelector(".thumb-dims");
    if (dims) dims.textContent = thumbDimsText(item);
    const size = card.querySelector(".thumb-size");
    if (size) size.textContent = thumbSizeText(item);

    const errText = thumbMetaErrorText(item);
    let errNode = card.querySelector(".thumb-error-line");
    if (errText) {
      if (!errNode) {
        const sub = card.querySelector(".thumb-sub");
        if (sub) sub.insertAdjacentHTML("afterend", `<div class="thumb-error-line" title="${esc(errText)}">${esc(errText)}</div>`);
      } else {
        errNode.title = errText;
        errNode.textContent = errText;
      }
    } else if (errNode) {
      errNode.remove();
    }

    const statusWrap = card.querySelector(".thumb-status");
    if (statusWrap) {
      const html = thumbStatusHtml(item);
      statusWrap.innerHTML = html;
      statusWrap.hidden = !html;
    }

    const ph = card.querySelector(".thumb-ph");
    const img = card.querySelector(".thumb-img");
    if (img) {
      if (item.thumbUrl) {
        if (img.getAttribute("src") !== item.thumbUrl) {
          img.classList.remove("is-revealing");
          img.src = item.thumbUrl;
          img.classList.add("is-revealing");
        }
        img.hidden = false;
        if (ph) ph.hidden = true;
      } else {
        img.hidden = true;
        img.removeAttribute("src");
        img.classList.remove("is-revealing");
        if (ph) { ph.hidden = false; ph.innerHTML = thumbPhHtml(item); }
      }
    }
  }

  function disconnectThumbObserver() {
    if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
    thumbVisible.clear();
  }

  function renderGrid({ animate = false } = {}) {
    const gen = ++gridRenderGen;
    disconnectThumbObserver();
    ui.thumbGrid.classList.toggle("no-row-anim", !animate);
    ui.thumbGrid.innerHTML = "";
    const items = state.items;
    if (!items.length || settings.view !== "grid" || ui.gridWrap.hidden) return;
    const attachObserver = () => {
      if (gen !== gridRenderGen || settings.view !== "grid") return;
      if (typeof IntersectionObserver === "function") {
        thumbObserver = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            const id = Number(entry.target.dataset.id);
            const item = itemById(id);
            if (!item) continue;
            if (entry.isIntersecting) {
              thumbVisible.add(id);
              queueThumb(item);
            } else {
              thumbVisible.delete(id);
            }
          }
        }, { root: ui.gridWrap, rootMargin: "240px 0px" });
        for (const card of ui.thumbGrid.querySelectorAll(".thumb-card")) thumbObserver.observe(card);
      } else {
        for (const item of items) queueThumb(item);
      }
    };
    if (items.length <= GRID_RENDER_CHUNK) {
      ui.thumbGrid.innerHTML = items.map((item, i) => thumbHtml(item, i)).join("");
      attachObserver();
      return;
    }
    // Very large folders: append a chunk per frame so the main thread stays
    // responsive instead of parsing thousands of cards in one innerHTML call.
    let i = 0;
    const step = () => {
      if (gen !== gridRenderGen) return;
      const chunk = items.slice(i, i + GRID_RENDER_CHUNK);
      ui.thumbGrid.insertAdjacentHTML("beforeend", chunk.map((item, k) => thumbHtml(item, i + k)).join(""));
      i += chunk.length;
      if (i < items.length) requestAnimationFrame(step);
      else attachObserver();
    };
    requestAnimationFrame(step);
  }

  function dropQueuedThumbs() {
    for (const id of thumbQueue) {
      const it = itemById(id);
      if (it && it.thumbState === "queued") it.thumbState = "idle";
    }
    thumbQueue = [];
  }

  function queueThumb(item) {
    if (!item || !item.meta || item.status === "error" || item.thumbUrl) return;
    if (item.thumbState === "queued" || item.thumbState === "loading" || item.thumbState === "done" || item.thumbState === "failed") return;
    item.thumbState = "queued";
    thumbQueue.push(item.id);
    pumpThumbs();
  }

  function maybeQueueThumb(item) {
    if (!item || !item.meta || item.thumbUrl || settings.view !== "grid" || ui.gridWrap.hidden) return;
    if (item.thumbState !== "idle") return;
    // Visibility is decided exclusively by IntersectionObserver. Reading
    // getBoundingClientRect right after patchCard forced a synchronous reflow
    // for every single image during scanning and processing.
    if (!thumbObserver) {
      // During chunked rendering of large folders the observer is attached
      // only after all chunks are in the DOM; do not bypass lazy loading.
      if (state.items.length <= 40) {
        thumbVisible.add(item.id);
        queueThumb(item);
      }
      return;
    }
    if (thumbVisible.has(item.id)) queueThumb(item);
  }

  function pumpThumbs() {
    const maxActive = Math.max(1, thumbPoolSize());
    while (thumbActive < maxActive && thumbQueue.length) {
      const id = thumbQueue.shift();
      const item = itemById(id);
      if (!item || !item.meta || item.thumbUrl || item.thumbState !== "queued") continue;
      thumbActive++;
      generateThumb(item, thumbGen).catch(() => { /* handled inside */ }).finally(() => {
        thumbActive = Math.max(0, thumbActive - 1);
        pumpThumbs();
      });
    }
  }

  function cacheFolderKey(item) {
    if (item && item.folderKey) return item.folderKey;
    return state.importMode ? `import:${state.importKey}` : `dir:${state.dirKey || state.dirName || ""}`;
  }

  function itemMtime(item) {
    return Number(item.mtime || (item.file && item.file.lastModified)) || 0;
  }

  function thumbCacheKey(item, side) {
    return `${THUMB_CACHE_VERSION}|${cacheFolderKey(item)}|${item.relPath}|${item.size || 0}|${itemMtime(item)}|${side}`;
  }

  function inspectCacheKey(item) {
    return `${META_CACHE_VERSION}|${cacheFolderKey(item)}|${item.relPath}|${item.size || 0}|${itemMtime(item)}`;
  }

  function updateCacheUI() {
    if (!ui.cacheInfo) return;
    const meta = cacheStats.metaCount ? t(" · 信息 {n} 条", { n: cacheStats.metaCount }) : "";
    const exif = cacheStats.exifCount ? t(" · EXIF {n} 条", { n: cacheStats.exifCount }) : "";
    const tiles = cacheStats.tileCount || cacheStats.tileBytes
      ? t(" · 高清瓦片 {n} 张 / {bytes}", { n: cacheStats.tileCount, bytes: formatBytes(cacheStats.tileBytes) })
      : "";
    ui.cacheInfo.textContent = cacheStats.count || cacheStats.metaCount || cacheStats.exifCount || tiles
      ? t("缩略图缓存：{bytes}{count}{meta}{exif}{tiles}", { bytes: formatBytes(cacheStats.bytes), count: cacheStats.count ? t("（{n} 张）", { n: cacheStats.count }) : "", meta, exif, tiles })
      : t("缩略图缓存：0 B");
    ui.clearCacheBtn.disabled = isBusy() || (cacheStats.bytes <= 0 && cacheStats.count <= 0 && cacheStats.metaCount <= 0 && cacheStats.exifCount <= 0 && cacheStats.tileBytes <= 0);
  }

  // Recount every store from its lightweight index/keys. Used after maintenance
  // or any write that raced with it; avoids drift from incremental deltas.
  async function recountCacheStats() {
    const [index, metaKeys, exifEntries, tileIndex] = await Promise.all([
      idbGetAll("cacheIndex"),
      idbKeys("meta"),
      idbGetAll("exif"),
      idbGetAll("tileIndex"),
    ]);
    let bytes = 0, count = 0;
    for (const e of index) {
      if (!e || typeof e.key !== "string" || !e.key.startsWith(`${THUMB_CACHE_VERSION}|`)) continue;
      bytes += Number(e.bytes) || 0;
      count += 1;
    }
    let metaCount = 0;
    for (const key of metaKeys) if (typeof key === "string" && key.startsWith(`${META_CACHE_VERSION}|`)) metaCount++;
    let tileBytes = 0, tileCount = 0;
    for (const e of tileIndex) {
      if (!e || typeof e.key !== "string" || !e.key.startsWith(`tile|${TILE_CACHE_VERSION}|`)) continue;
      tileBytes += Number(e.bytes) || 0;
      if (e.kind === "tile") tileCount += 1;
    }
    let exifCount = 0, exifBytes = 0;
    for (const e of exifEntries) {
      if (!e || typeof e.key !== "string" || !e.key.startsWith(`${EXIF_CACHE_VERSION}|`)) continue;
      exifCount += 1;
      exifBytes += Number(e.bytes) || (e.data ? JSON.stringify(e.data).length : 0);
    }
    cacheStats = { bytes, count, metaCount, tileBytes, tileCount, exifCount, exifBytes };
    updateCacheUI();
  }

  async function loadThumbCacheStats() {
    await recountCacheStats();
    cacheStatsLoaded = true;
    updateCacheUI();
  }

  async function resolveThumbCacheBudget() {
    if (thumbCacheBudgetOverridden) return thumbCacheBudget;
    try {
      if (navigator.storage && typeof navigator.storage.estimate === "function") {
        const est = await navigator.storage.estimate();
        const quota = Number(est && est.quota) || 0;
        if (quota > 0) {
          thumbCacheBudget = Math.max(
            THUMB_CACHE_MIN_BUDGET,
            Math.min(THUMB_CACHE_LIMIT, Math.floor(quota * THUMB_CACHE_QUOTA_RATIO))
          );
        }
      }
    } catch (_) { /* keep the default budget */ }
    return thumbCacheBudget;
  }

  function requestPersistentStorage() {
    if (persistRequested) return;
    persistRequested = true;
    try {
      if (navigator.storage && typeof navigator.storage.persist === "function") {
        navigator.storage.persist().catch(() => {});
      }
    } catch (_) { /* ignore */ }
  }

  function cacheEntryBytes(e) {
    return Number(e && (e.bytes || (e.blob && e.blob.size))) || 0;
  }

  // Startup / on-demand maintenance: drop legacy-version entries, expire cold
  // entries by idle time, then enforce the thumbnail size budget with LRU eviction.
  function runCacheMaintenance() {
    if (cacheMaintenancePromise) return cacheMaintenancePromise;
    cacheMaintenancePromise = (async () => {
      await resolveThumbCacheBudget();
      const now = Date.now();
      const thumbPrefix = `${THUMB_CACHE_VERSION}|`;
      const metaPrefix = `${META_CACHE_VERSION}|`;
      const exifPrefix = `${EXIF_CACHE_VERSION}|`;

      // Thumbnails are tracked through the small cacheIndex store, so startup
      // maintenance never has to materialise the blob records themselves.
      const index = await idbGetAll("cacheIndex");
      const indexed = new Set(index.map((e) => e && e.key).filter(Boolean));
      // v2 databases (and hand-seeded/test data) can contain thumbnail blobs
      // with no index record. A key cursor finds them without reading blobs.
      for (const key of await idbKeys("thumbs")) {
        if (indexed.has(key)) continue;
        // A thumbnail can finish its atomic write after the index snapshot
        // above. Re-index a fresh current-version blob instead of deleting it.
        const rec = await idbGet("thumbs", key);
        const lastUsed = Number(rec && rec.lastUsed) || 0;
        if (rec && String(key).startsWith(thumbPrefix) && lastUsed && now - lastUsed <= CACHE_MAX_IDLE_MS) {
          const bytes = cacheEntryBytes(rec);
          index.push({ key, bytes, lastUsed });
          indexed.add(key);
          await idbPut("cacheIndex", { key, bytes, lastUsed }, key);
          continue;
        }
        await idbDelete("thumbs", key);
        await idbDelete("cacheIndex", key);
      }
      const liveThumbs = [];
      let bytes = 0;
      for (const e of index) {
        const key = e && typeof e.key === "string" ? e.key : null;
        const lastUsed = Number(e && e.lastUsed) || 0;
        if (!key || !key.startsWith(thumbPrefix) || now - lastUsed > CACHE_MAX_IDLE_MS) {
          if (key) {
            await idbDelete("thumbs", key);
            await idbDelete("cacheIndex", key);
          }
          continue;
        }
        const sz = Number(e.bytes) || 0;
        liveThumbs.push({ key, bytes: sz, lastUsed });
        bytes += sz;
      }
      liveThumbs.sort((a, b) => a.lastUsed - b.lastUsed);
      const target = thumbCacheBudget * THUMB_CACHE_TARGET_RATIO;
      let count = liveThumbs.length;
      for (const e of liveThumbs) {
        if (bytes <= target) break;
        await idbDelete("thumbs", e.key);
        await idbDelete("cacheIndex", e.key);
        bytes = Math.max(0, bytes - e.bytes);
        count = Math.max(0, count - 1);
      }

      const metas = await idbGetAll("meta");
      let metaCount = 0;
      for (const e of metas) {
        const key = e && typeof e.key === "string" ? e.key : null;
        const lastUsed = Number(e && e.lastUsed) || 0;
        if (!key || !key.startsWith(metaPrefix) || now - lastUsed > CACHE_MAX_IDLE_MS) {
          if (key) await idbDelete("meta", key);
          continue;
        }
        metaCount++;
      }

      const exifs = await idbGetAll("exif");
      for (const e of exifs) {
        const key = e && typeof e.key === "string" ? e.key : null;
        const lastUsed = Number(e && e.lastUsed) || 0;
        if (!key || !key.startsWith(exifPrefix) || now - lastUsed > EXIF_CACHE_MAX_IDLE_MS) {
          if (key) await idbDelete("exif", key);
        }
      }

      const tileIndex = await idbGetAll("tileIndex");
      const knownTileKeys = new Set();
      const liveTiles = [];
      let tileTotal = 0;
      for (const e of tileIndex) {
        const key = e && typeof e.key === "string" ? e.key : null;
        const lastUsed = Number(e && e.lastUsed) || 0;
        if (!key || !key.startsWith(`tile|${TILE_CACHE_VERSION}|`) || now - lastUsed > TILE_CACHE_MAX_IDLE_MS) {
          if (key) {
            await idbDelete("tiles", key);
            await idbDelete("tileIndex", key);
          }
          continue;
        }
        knownTileKeys.add(key);
        const sz = Number(e.bytes) || 0;
        liveTiles.push({ key, bytes: sz, kind: e.kind || "", lastUsed });
        tileTotal += sz;
      }
      // Tile blobs whose index record is gone (crash / interrupted clear) are
      // invisible to the index loop and would otherwise stay forever.
      for (const key of await idbKeys("tiles")) {
        if (knownTileKeys.has(key)) continue;
        // An atomic tilePutEntries write may have committed after the index
        // snapshot; keep it if its index record exists now.
        if (await idbGet("tileIndex", key)) continue;
        await idbDelete("tiles", key);
      }
      liveTiles.sort((a, b) => a.lastUsed - b.lastUsed);
      const tileTarget = TILE_CACHE_LIMIT * 0.8;
      for (const e of liveTiles) {
        if (tileTotal > tileTarget) {
          await idbDelete("tiles", e.key);
          await idbDelete("tileIndex", e.key);
          tileTotal = Math.max(0, tileTotal - e.bytes);
          continue;
        }
      }

      // Recount from the indexes so writes that raced with maintenance are
      // reflected exactly once instead of being overwritten or double-counted.
      await recountCacheStats();
      cacheStatsLoaded = true;
      updateCacheUI();
    })().catch(() => { /* cache is best-effort */ }).finally(() => {
      cacheMaintenancePromise = null;
    });
    return cacheMaintenancePromise;
  }

  async function trimThumbCache() {
    if (cacheTrimming) return;
    if (!cacheStatsLoaded || cacheStats.bytes <= thumbCacheBudget) return;
    cacheTrimming = true;
    try {
      const index = await idbGetAll("cacheIndex");
      const live = [];
      let bytes = 0;
      for (const e of index) {
        if (!e || typeof e.key !== "string") continue;
        const sz = Number(e.bytes) || 0;
        live.push({ key: e.key, bytes: sz, lastUsed: Number(e.lastUsed) || 0 });
        bytes += sz;
      }
      live.sort((a, b) => a.lastUsed - b.lastUsed);
      const target = thumbCacheBudget * THUMB_CACHE_TARGET_RATIO;
      const evict = [];
      for (const e of live) {
        if (bytes <= target) break;
        evict.push(e.key);
        bytes = Math.max(0, bytes - e.bytes);
      }
      if (evict.length) {
        await idbBatchDelete(["thumbs", "cacheIndex"], evict);
        await recountCacheStats();
      }
    } finally {
      cacheTrimming = false;
    }
  }

  async function clearThumbCache() {
    if (isBusy() || cacheClearing) return;
    cacheClearing = true;
    cacheGeneration++;
    tileCacheEpoch++;
    lbTiles.writeEpoch = (lbTiles.writeEpoch || 0) + 1;
    basePreviewMem.clear();
    canonicalInflight.clear();
    try { thumbPool.cancelByTag("canon|"); } catch (_) { /* ignore */ }
    try { thumbPool.cancelByTag("inspector|"); } catch (_) { /* ignore */ }
    // Stop queued lazy thumbnails from immediately refilling the cache; tasks
    // already in flight finish in memory but skip their cache write because
    // their captured generation is now stale.
    dropQueuedThumbs();
    let allOk = false;
    try {
      if (cacheMaintenancePromise) { try { await cacheMaintenancePromise; } catch (_) { /* ignore */ } }
      const results = [];
      for (const store of ["thumbs", "cacheIndex", "meta", "exif", "tiles", "tileIndex"]) {
        results.push(await idbClear(store));
      }
      // Recent folder handles/names are also local residue (#139).
      results.push(await idbClear("handles"));
      allOk = results.every(Boolean);
      if (allOk) {
        recentDirs = [];
        renderEmptyModeUI();
        await recountCacheStats();
        cacheStatsLoaded = true;
      }
    } finally {
      cacheClearing = false;
    }
    if (allOk) {
      // Keep the current base image/texture and zoom; only rebuild HD tiles
      // from the cleared persistent cache on demand.
      resetLightboxTiles();
      rescheduleLightboxAfterCacheClear();
      updateCacheUI();
      toast(t("本地缓存已清除（缩略图、图片信息、EXIF、高清瓦片；当前画面保留）"), "info", 3000);
    } else {
      await recountCacheStats();
      updateCacheUI();
      toast(t("清除缓存失败，请检查浏览器存储状态后重试"), "error", 4200);
    }
  }

  function attachThumb(item, blob) {
    if (!item || !blob) return;
    if (item.thumbUrl) { try { URL.revokeObjectURL(item.thumbUrl); } catch (_) { /* ignore */ } }
    item.thumbUrl = URL.createObjectURL(blob);
    item.thumbState = "done";
    patchCard(item);
  }

  async function generateThumb(item, gen) {
    const cacheGen = cacheGeneration;
    item.thumbState = "loading";
    const side = thumbMaxSide();
    const key = thumbCacheKey(item, side);
    try {
      const cached = await idbGet("thumbs", key);
      if (gen !== thumbGen) return;
      if (cached && cached.blob) {
        state.thumbHits++;
        const now = Date.now();
        if (cacheGen === cacheGeneration && !cacheClearing && now - (Number(cached.lastUsed) || 0) > CACHE_TOUCH_INTERVAL_MS) {
          idbPutThumb({ ...cached, key, bytes: cached.bytes || cached.blob.size, lastUsed: now }).catch(() => {});
        }
        attachThumb(item, cached.blob);
        return;
      }
      state.thumbMisses++;
      const file = item.file || await item.fileHandle.getFile();
      item.file = file;
      const meta = item.meta;
      const scale = Math.min(1, side / Math.max(meta.width, meta.height));
      const rw = Math.max(1, Math.round(meta.width * scale));
      const rh = Math.max(1, Math.round(meta.height * scale));
      const large = isLargePreviewDims(meta.width, meta.height);
      const canonBox = canonicalPreviewBox({ w: meta.width, h: meta.height });
      const sourceKey = tileSourceKey(item, "orig");
      let reply = null;
      if (large) {
        // If a canonical preview was already produced (by a preview or an
        // earlier full TIFF thumbnail decode), derive the thumbnail from it
        // instead of decoding the huge original again.
        let cachedPreview = memGetBasePreview(basePreviewKey(sourceKey, canonBox.w, canonBox.h));
        if (!cachedPreview || !cachedPreview.blob) {
          const got = await tileGetBaseChecked(sourceKey, canonBox.w, canonBox.h)
            .catch(() => ({ ok: false, value: null }));
          if (gen !== thumbGen) return;
          if (got && got.value) {
            cachedPreview = { blob: got.value, w: canonBox.w, h: canonBox.h, sourceKey, box: canonBox };
            memPutBasePreview(basePreviewKey(sourceKey, canonBox.w, canonBox.h), cachedPreview);
          }
        }
        if (!cachedPreview || !cachedPreview.blob) {
          // A foreground canonical decode may just have preempted this heavy
          // thumbnail; wait for that shared decode instead of starting another.
          const inflight = canonicalInflight.get(basePreviewKey(sourceKey, canonBox.w, canonBox.h));
          if (inflight) {
            try {
              const canon = await inflight;
              if (gen !== thumbGen) return;
              if (canon && canon.blob) cachedPreview = canon;
            } catch (_) { /* fall back to a normal thumbnail request */ }
          }
        }
        if (cachedPreview && cachedPreview.blob) {
          reply = await thumbPool.requestRender(
            cachedPreview.blob, rw, rh, "webp", [255, 255, 255], THUMB_QUALITY, meta,
            `thumbrender|${item.id}|${gen}`, 1
          );
        }
      }
      if (!reply) {
        const fmt = String(meta.format || "").toLowerCase();
        const wantCanonical = large && (
          fmt === "tiff" ||
          (fmt === "jpeg" && jpegEighthFitsCanonical(meta, canonBox))
        );
        reply = await thumbPool.request(file, rw, rh, THUMB_QUALITY, meta, {
          wantCanonical, canonicalW: canonBox.w, canonicalH: canonBox.h,
          tag: `thumb|${item.id}|${gen}`,
        });
      }
      if (gen !== thumbGen) return;
      if (large && reply && reply.previewBlob && reply.previewBlob.size) {
        // A full TIFF decode produced both the thumbnail and a canonical
        // preview: cache the latter for inspector/lightbox reuse.
        const entryPreview = {
          blob: reply.previewBlob,
          w: reply.previewWidth || canonBox.w,
          h: reply.previewHeight || canonBox.h,
          sourceKey, box: canonBox,
        };
        memPutBasePreview(basePreviewKey(sourceKey, canonBox.w, canonBox.h), entryPreview);
        if (cacheGen === cacheGeneration && !cacheClearing) {
          tilePutBase(sourceKey, canonBox.w, canonBox.h, reply.previewBlob).catch(() => { /* best effort */ });
        }
      }
      const blob = reply.blob;
      if (!blob) throw new Error(t("无法生成图像"));
      const entry = {
        key, blob, bytes: blob.size, relPath: item.relPath, width: reply.width || rw, height: reply.height || rh,
        targetSide: side, created: Date.now(), lastUsed: Date.now(),
      };
      const saved = cacheGen === cacheGeneration && !cacheClearing
        ? await idbPutThumb(entry)
        : { ok: false, old: null };
      if (saved && saved.ok) {
        if (cacheMaintenancePromise) {
          // Maintenance snapshots the index before this write may have landed;
          // recount after it settles instead of double-counting the delta.
          try { await cacheMaintenancePromise; } catch (_) { /* ignore */ }
          if (cacheStatsLoaded) await recountCacheStats();
        } else if (!cacheStatsLoaded) {
          await loadThumbCacheStats();
        } else {
          if (saved.old) {
            cacheStats.bytes = Math.max(0, cacheStats.bytes - (Number(saved.old.bytes) || 0));
            cacheStats.count = Math.max(0, cacheStats.count - 1);
          }
          cacheStats.bytes += entry.bytes;
          cacheStats.count += 1;
          updateCacheUI();
          trimThumbCache().catch(() => { /* ignore */ });
        }
      }
      if (gen !== thumbGen) return;
      attachThumb(item, blob);
    } catch (err) {
      if (gen !== thumbGen) return;
      if (err && err.name === "AbortError") {
        // Foreground preview preempted this heavy thumbnail job; retry it
        // once the foreground work releases the slot instead of failing.
        item.thumbState = "idle";
        patchCard(item);
        setTimeout(() => {
          if (gen !== thumbGen || !thumbVisible.has(item.id)) return;
          const it = itemById(item.id);
          if (it && it.thumbState === "idle") queueThumb(it);
        }, 250);
        return;
      }
      item.thumbState = "failed";
      patchCard(item);
    }
  }

  function releaseThumbs() {
    thumbGen++;
    thumbQueue = [];
    disconnectThumbObserver();
    for (const it of state.items) {
      if (it.thumbUrl) {
        try { URL.revokeObjectURL(it.thumbUrl); } catch (_) { /* ignore */ }
        it.thumbUrl = null;
      }
    }
  }

  function syncViewSeg() {
    const view = settings.view === "list" ? "list" : "grid";
    const busy = isBusy();
    for (const b of ui.viewSeg.querySelectorAll("button[data-view]")) {
      const on = b.dataset.view === view;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
      b.disabled = busy || (!state.dirHandle && !state.items.length);
    }
  }

  function applyView({ animate = false } = {}) {
    const view = settings.view === "list" ? "list" : "grid";
    const hasItems = state.items.length > 0;
    ui.gridWrap.hidden = !(hasItems && view === "grid");
    ui.tableWrap.hidden = !(hasItems && view === "list");
    if (view === "list") {
      dropQueuedThumbs();
      gridRenderGen++;
      disconnectThumbObserver();
      if (ui.thumbGrid.firstChild) ui.thumbGrid.innerHTML = "";
    } else if (ui.fileRows.firstChild) {
      ui.fileRows.innerHTML = "";
    }
    syncViewSeg();
    if (!hasItems) {
      gridRenderGen++;
      disconnectThumbObserver();
      if (ui.thumbGrid.firstChild) ui.thumbGrid.innerHTML = "";
      if (ui.fileRows.firstChild) ui.fileRows.innerHTML = "";
      return;
    }
    if (view === "grid") renderGrid({ animate });
    else { disconnectThumbObserver(); renderRows({ animate }); }
  }

  function updateRow(item) {
    const tr = rowEl(item.id);
    if (tr) {
      ui.fileRows.classList.add("no-row-anim");
      const idx = Number.isInteger(item.index) && item.index >= 0 ? item.index : 0;
      tr.outerHTML = rowHtml(item, idx);
    }
    patchCard(item);
    maybeQueueThumb(item);
    // refreshStats() already updates the select-all state; doing it here for
    // every image was another O(n) scan of the whole table.
  }

  function syncItemSelectionDom(item) {
    const on = !!item.selected;
    const tr = rowEl(item.id);
    if (tr) {
      tr.classList.toggle("is-selected", on);
      const cb = tr.querySelector('input[data-role="select"]');
      if (cb) cb.checked = on;
    }
    const card = cardEl(item.id);
    if (card) {
      card.classList.toggle("is-selected", on);
      const cb = card.querySelector('input[data-role="select"]');
      if (cb) cb.checked = on;
    }
    if (lb.open && lb.itemId === item.id) updateLightboxSelectBtn();
  }

  // ------------------------------------------------------------- directory scan
  // Coalesce the per-image "inspecting" UI work into one frame. Writing to the
  // DOM and then reading getBoundingClientRect for every image was the single
  // biggest source of jank on large folders (3.4 s of forced layout / 300 imgs).
  const scanUi = (() => {
    let raf = 0;
    let pending = [];
    let ctx = null;
    function schedule(seq, done, total, item, label) {
      ctx = { seq, done, total, label, name: item ? item.name : "" };
      if (item) pending.push(item);
      if (raf) return;
      raf = typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(flush)
        : setTimeout(flush, 16);
    }
    function flush() {
      if (raf) {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
        else clearTimeout(raf);
        raf = 0;
      }
      const c = ctx;
      ctx = null;
      const items = pending;
      pending = [];
      if (!c || c.seq !== state.scanSeq) return;
      if (items.length) {
        ui.fileRows.classList.add("no-row-anim");
        for (const it of items) updateRow(it);
      }
      refreshStats();
      setScanProgress(c.label || t("正在检测图片信息…"), `${c.done} / ${c.total}`, c.name);
    }
    function cancel() {
      pending = [];
      ctx = null;
      if (raf) {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
        else clearTimeout(raf);
        raf = 0;
      }
    }
    return { schedule, cancel, flush };
  })();

  // One session per scan: a single batched read for all meta keys and batched
  // writes of the misses. Replaces ~600 individual IDB transactions per 300
  // images with a handful, which is the main reason "detecting" felt slow.
  function createInspectSession(items) {
    const cache = new Map();
    const pending = new Map();
    const newKeys = new Set();
    const keys = items.map((it) => inspectCacheKey(it)).filter(Boolean);
    const ready = idbGetMany("meta", keys).then((found) => {
      for (const [k, v] of found) cache.set(k, v);
    });
    return {
      ready,
      get(key) { return cache.get(key); },
      put(key, meta, isNew) {
        const entry = { key, meta, lastUsed: Date.now() };
        cache.set(key, entry);
        pending.set(key, entry);
        if (isNew) newKeys.add(key);
        if (pending.size >= INSPECT_WRITE_BATCH) return this.flush();
        return Promise.resolve();
      },
      async flush() {
        if (!pending.size) return;
        const entries = [...pending.entries()];
        pending.clear();
        const fresh = newKeys.size;
        newKeys.clear();
        const ok = await idbPutMany("meta", entries);
        if (ok && fresh) {
          if (cacheMaintenancePromise) {
            try { await cacheMaintenancePromise; } catch (_) { /* ignore */ }
            if (cacheStatsLoaded) await recountCacheStats();
          } else if (cacheStatsLoaded) {
            cacheStats.metaCount += fresh;
            updateCacheUI();
          }
        }
      },
    };
  }

  async function walkDirectory(dir, dirRel, isRoot, out, subOut, subErrors) {
    const entries = [];
    try {
      for await (const [name, handle] of dir.entries()) entries.push([name, handle]);
    } catch (err) {
      if (isRoot) throw err;
      if (subErrors) subErrors.push({ dir: dirRel.join("/"), error: friendlyError(err) });
      return;
    }
    // Reserve output slots in entry order, then fill file metadata with a small
    // concurrency window. Directory recursion stays sequential to preserve order.
    const slots = [];
    for (const [name, handle] of entries) {
      if (name.startsWith(".")) continue;
      if (handle.kind === "directory") {
        // Never descend into our own output subfolder, even when nested under
        // a source subdirectory (otherwise results get re-processed).
        if (settings.outputMode === "subfolder" && subOut && name === subOut) continue;
        if (!settings.recursive) continue;
        await walkDirectory(handle, [...dirRel, name], false, out, subOut, subErrors);
      } else if (handle.kind === "file" && isSupportedFile(name)) {
        // Record the reserved position now: recursive directories encountered
        // later will append to out, so the slots are not necessarily contiguous.
        slots.push({ name, handle, index: out.length });
        out.push(null);
      }
    }
    if (!slots.length) return;
    let cursor = 0;
    const readOne = async () => {
      while (cursor < slots.length) {
        const pos = cursor++;
        const { name, handle, index } = slots[pos];
        let file = null, size = 0, mtime = 0, preError = null;
        try {
          file = await handle.getFile();
          size = file.size;
          mtime = Number(file.lastModified) || 0;
        } catch (err) {
          preError = friendlyError(err);
        }
        out[index] = {
          name, dirRel, dirHandle: dir, fileHandle: handle, file, size, mtime, preError,
          sortKey: (dirRel.length ? dirRel.join("/") + "/" : "") + name,
        };
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(WALK_READ_CONCURRENCY, slots.length) },
      () => readOne()
    ));
  }

  function applyInspectResult(item, rawMeta) {
    const meta = normalizeInspectMeta(rawMeta);
    if (meta.ok) {
      item.meta = meta;
      item.status = "idle";
      item.selectable = true;
      item.selected = true;
      item.error = null;
    } else {
      item.meta = null;
      item.status = "error";
      item.selectable = false;
      item.selected = false;
      item.error = translateMetaError(meta, t("无法读取图片信息"));
    }
  }

  async function inspectItem(item, session, seq) {
    if (item.status === "error") return;
    const key = item.inspectKey || (item.inspectKey = inspectCacheKey(item));
    if (key) {
      const cached = session ? session.get(key) : await idbGet("meta", key);
      if (seq != null && seq !== state.scanSeq) return;
      if (cached && cached.meta && typeof cached.meta === "object") {
        state.inspectHits++;
        applyInspectResult(item, cached.meta);
        const now = Date.now();
        if (now - (Number(cached.lastUsed) || 0) > CACHE_TOUCH_INTERVAL_MS) {
          if (session) session.put(key, cached.meta, false);
          else idbPut("meta", { ...cached, lastUsed: now }, key).catch(() => {});
        }
        return;
      }
    }
    state.inspectMisses++;
    let resultMeta = null;
    try {
      const file = item.file || await item.fileHandle.getFile();
      item.file = file;
      item.size = item.size || file.size || 0;
      if (!item.mtime && file.lastModified) item.mtime = file.lastModified;
      const fileSize = Number(file.size) || 0;
      // TIFF IFD/strip arrays are often at the end of the file; allow a much
      // larger bounded prefix before giving up on those files.
      const isTiff = /\.tiff?$/i.test(item.name || "");
      const maxBytes = Math.min(fileSize, isTiff ? 128 * 1024 * 1024 : INSPECT_MAX_BYTES);
      let limit = Math.min(fileSize, INSPECT_START_BYTES);
      for (;;) {
        let head, reply;
        try {
          head = await file.slice(0, limit).arrayBuffer();
          reply = await workerClient.request("inspect", { bytes: head }, [head]);
        } catch (inspectErr) {
          // Transient worker/WASM failure: retry with a bounded backoff
          // instead of writing a poisoned "unreadable" cache entry.
          if (inspectErr && /初始化|核心|尚未就绪|处理核心|init/i.test(String(inspectErr.message || inspectErr))) {
            await new Promise((r) => setTimeout(r, 250));
            if (limit < maxBytes) { limit = Math.min(maxBytes, limit * 2); continue; }
          }
          throw inspectErr;
        }
        let meta = reply.meta || { ok: false, error: t("无法读取图片信息") };
        if (meta && meta.retry && limit < maxBytes) {
          const next = Math.min(maxBytes, Math.max(limit * 2, limit + 1));
          if (next > limit) { limit = next; continue; }
        }
        if (meta && meta.retry) {
          meta = { ...meta };
          delete meta.retry;
          if (!meta.errorCode) meta.errorCode = "header_truncated";
        }
        resultMeta = normalizeInspectMeta(meta);
        break;
      }
    } catch (err) {
      resultMeta = normalizeInspectMeta({ ok: false, error: friendlyError(err) });
    }
    if (seq != null && seq !== state.scanSeq) return;
    applyInspectResult(item, resultMeta);
    // Only deterministic failures (decoder-reported error codes) may be
    // cached. A transient worker crash / WASM-not-ready failure must be
    // retried on the next scan instead of poisoning the cache for 90 days.
    const cacheable = !!(resultMeta && (resultMeta.ok || resultMeta.errorCode));
    if (cacheable && session) {
      await session.put(key, resultMeta, true);
    } else if (cacheable) {
      const saved = await idbPut("meta", { key, meta: resultMeta, lastUsed: Date.now() }, key);
      if (saved) {
        if (cacheMaintenancePromise) {
          try { await cacheMaintenancePromise; } catch (_) { /* ignore */ }
          if (cacheStatsLoaded) await recountCacheStats();
        } else if (cacheStatsLoaded) {
          cacheStats.metaCount += 1;
          updateCacheUI();
        }
      }
    }
  }

  function resetForScan(folderText) {
    state.status = "scanning";
    state.cancelRequested = false;
    releaseThumbs();
    setItems([]);
    state.activeId = null;
    ui.summaryBanner.hidden = true;
    ui.summaryActions.hidden = true;
    clearPreview();
    renderExifPanel(null);
    ui.folderName.textContent = folderText || t("未命名文件夹");
    ui.folderName.classList.remove("is-empty");
    ui.emptyState.hidden = true;
    ui.viewSeg.hidden = false;
    closeLightbox();
  }

  function makeItem(fields) {
    return {
      id: state.nextId++,
      index: 0,
      name: fields.name,
      dirRel: fields.dirRel || [],
      relPath: fields.relPath || fields.name,
      folderKey: fields.folderKey || (state.importMode ? `import:${state.importKey}` : `dir:${state.dirKey || state.dirName || ""}`),
      fileHandle: fields.fileHandle || null,
      dirHandle: fields.dirHandle || null,
      file: fields.file || null,
      size: fields.size || 0,
      mtime: fields.mtime || (fields.file && fields.file.lastModified) || 0,
      meta: null,
      selected: false,
      selectable: false,
      status: fields.preError ? "error" : "inspecting",
      result: null,
      resultBlob: null,
      error: fields.preError || null,
      thumbUrl: null,
      thumbState: "idle",
      exif: null,
      plan: null,
      engineHintText: "",
    };
  }

  // Shared inspection loop for folder scans and imports. Cache lookups and
  // writes are batched; DOM updates happen at most once per animation frame.
  async function runInspection(seq, label) {
    const total = state.items.length;
    if (!total) return;
    scanUi.cancel();
    setScanProgress(label, `0 / ${total}`, "");
    let session = null;
    try {
      session = createInspectSession(state.items);
      await session.ready;
      if (seq !== state.scanSeq) return;
      let cursor = 0, done = 0;
      const runner = async () => {
        while (cursor < total) {
          if (seq !== state.scanSeq) return;
          const item = state.items[cursor++];
          await inspectItem(item, session, seq);
          done++;
          if (seq !== state.scanSeq) return;
          scanUi.schedule(seq, done, total, item, label);
        }
      };
      await Promise.all(Array.from({ length: Math.min(INSPECT_CONCURRENCY, total) }, () => runner()));
    } finally {
      if (session) {
        try { await session.flush(); } catch (_) { /* ignore */ }
      }
      if (seq === state.scanSeq) scanUi.flush();
    }
  }

  function handleInspectionFailure(seq, err) {
    if (seq !== state.scanSeq) return;
    const msg = friendlyError(err);
    for (const it of state.items) {
      if (it.status === "inspecting") {
        it.status = "error";
        it.meta = null;
        it.selectable = false;
        it.selected = false;
        it.error = msg;
      }
    }
    applyView({ animate: false });
    finishScan(seq, state.items.length);
  }

  async function scanCurrent() {
    if (!state.dirHandle) return;
    flushSettingsCommit();
    const seq = ++state.scanSeq;
    state.importMode = false;
    if (!state.dirKey) {
      const dirId = await addRecentDir(state.dirHandle);
      state.dirKey = dirId || state.dirName || "";
    }
    resetForScan(state.dirName || t("未命名文件夹"));
    ui.rescanBtn.hidden = false;
    ui.changeFolderBtn.hidden = false;
    ui.changeFolderBtn.textContent = t("更换文件夹");
    renderEmptyModeUI();
    renderSettings();
    applyView({ animate: false });
    refreshStats();
    setScanProgress(t("正在扫描文件夹…"), "—", "");

    const found = [];
    const subErrors = [];
    const subOut = settings.outputMode === "subfolder" ? sanitizeSubfolder(settings.subfolder) : "";
    try {
      await walkDirectory(state.dirHandle, [], true, found, subOut, subErrors);
    } catch (err) {
      if (seq !== state.scanSeq) return;
      handleRootScanFailure(err);
      return;
    }
    if (seq !== state.scanSeq) return;
    if (subErrors.length) {
      toast(t("有 {n} 个子文件夹无法读取，已跳过", { n: subErrors.length }), "error", 4600);
    }

    const folderKey = `dir:${state.dirKey || state.dirName || ""}`;
    found.sort((a, b) => compareNames(a.sortKey, b.sortKey));
    setItems(found.map((f, idx) => {
      const it = makeItem({
        name: f.name, dirRel: f.dirRel, relPath: (f.dirRel.length ? f.dirRel.join("/") + "/" : "") + f.name,
        folderKey,
        fileHandle: f.fileHandle, dirHandle: f.dirHandle, file: f.file, size: f.size, mtime: f.mtime, preError: f.preError,
      });
      it.index = idx;
      return it;
    }));

    applyView({ animate: state.items.length <= 200 });
    refreshStats();

    const total = state.items.length;
    if (!total) {
      finishScan(seq, 0);
      return;
    }
    try {
      await runInspection(seq, t("正在检测图片信息…"));
    } catch (err) {
      handleInspectionFailure(seq, err);
      return;
    }
    if (seq !== state.scanSeq) return;
    finishScan(seq, total);
  }

  async function importFiles(fileList) {
    const files = Array.from(fileList || []).filter((file) => file && isSupportedFile(file.name || ""));
    ui.fileInput.value = "";
    if (isBusy()) return;
    flushSettingsCommit();
    if (!files.length) {
      toast(t("没有找到支持的图片（JPG / PNG / WebP / BMP / GIF / TIFF）"), "error", 3600);
      return;
    }
    const seq = ++state.scanSeq;
    state.importMode = true;
    state.dirHandle = null;
    state.dirName = t("导入的图片");
    // Each import batch gets a unique cache identity so a rebuilt FileList with
    // the same names/sizes/mtimes does not collide with an earlier batch.
    state.importKey = `imp:${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`;
    requestPersistentStorage();
    resetForScan(state.dirName);
    ui.rescanBtn.hidden = true;
    ui.changeFolderBtn.hidden = false;
    ui.changeFolderBtn.textContent = t("重新导入");
    renderEmptyModeUI();
    renderSettings();
    refreshStats();
    setScanProgress(t("正在读取导入的文件…"), `0 / ${files.length}`, "");

    const importFolderKey = `import:${state.importKey}`;
    const sorted = files.slice().sort((a, b) => compareNames(a.name, b.name));
    setItems(sorted.map((file, idx) => {
      const it = makeItem({ name: file.name, dirRel: [], relPath: file.name, folderKey: importFolderKey, file, size: file.size || 0, mtime: file.lastModified || 0 });
      it.index = idx;
      return it;
    }));
    applyView({ animate: state.items.length <= 200 });
    refreshStats();
    const total = state.items.length;
    try {
      await runInspection(seq, t("正在检测图片信息…"));
    } catch (err) {
      handleInspectionFailure(seq, err);
      return;
    }
    if (seq !== state.scanSeq) return;
    finishScan(seq, total);
  }

  function handleRootScanFailure(err) {
    state.dirHandle = null;
    state.dirName = "";
    setItems([]);
    state.activeId = null;
    state.status = "empty";
    hideProgress();
    ui.folderName.textContent = t("尚未选择");
    ui.folderName.classList.add("is-empty");
    ui.rescanBtn.hidden = true;
    ui.changeFolderBtn.hidden = true;
    ui.viewSeg.hidden = true;
    disconnectThumbObserver();
    ui.gridWrap.hidden = true;
    ui.tableWrap.hidden = true;
    ui.emptyState.hidden = false;
    clearPreview();
    renderEmptyModeUI();
    renderSettings();
    refreshStats();
    toast(t("读取文件夹失败：{err}", { err: friendlyError(err) }), "error", 5200);
  }

  function finishScan(seq, total) {
    if (seq !== state.scanSeq) return;
    state.status = "ready";
    hideProgress();
    if (!total) {
      disconnectThumbObserver();
      ui.gridWrap.hidden = true;
      ui.tableWrap.hidden = true;
      ui.emptyState.hidden = false;
      renderEmptyModeUI();
    }
    renderSettings();
    refreshStats();
    renderPreviewNow();
    if (total) {
      const bad = state.items.filter((i) => i.status === "error").length;
      if (bad) toast(t("已载入 {n} 张图片，其中 {bad} 张无法读取", { n: total, bad }), "info", 4600);
      else toast(t("已载入 {n} 张图片", { n: total }), "success", 2600);
    } else {
      toast(t("这个文件夹里没有找到支持的图片（JPG / PNG / WebP / BMP / GIF / TIFF）"), "error", 4600);
    }
  }

  async function loadFolder(handle) {
    state.dirHandle = handle;
    state.dirName = handle.name || t("未命名文件夹");
    state.importMode = false;
    closeSheet();
    // Stable per-folder identity (not just the basename) keeps two same-named
    // folders at different paths from sharing thumbnail/meta/tile caches.
    const dirId = await addRecentDir(handle);
    state.dirKey = dirId || state.dirName || "";
    requestPersistentStorage();
    await scanCurrent();
  }

  async function pickFolder() {
    if (isBusy()) return;
    if (!supportsFSA) {
      toast(t("当前浏览器不支持目录写入，请使用桌面版 Chrome 或 Edge"), "error", 5200);
      return;
    }
    const startIn = recentDirs[0] && recentDirs[0].handle;
    let handle;
    try {
      const baseOpts = { id: "imgresizer-images", mode: "readwrite" };
      try {
        handle = await window.showDirectoryPicker(startIn ? { ...baseOpts, startIn } : baseOpts);
      } catch (err) {
        if (startIn && err && err.name === "TypeError") {
          handle = await window.showDirectoryPicker(baseOpts);
        } else {
          throw err;
        }
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
      toast(t("无法打开文件夹：{err}", { err: friendlyError(err) }), "error", 5200);
      return;
    }
    if (!handle) return;
    await loadFolder(handle);
  }

  async function resumeFolder(entry) {
    if (isBusy() || !entry || !entry.handle) return;
    if (!supportsFSA) { toast(t("当前浏览器不支持继续上次文件夹"), "error", 3600); return; }
    const handle = entry.handle;
    let permitted = false;
    try {
      // Must be the first await inside the click gesture (permission prompt).
      if (typeof handle.requestPermission === "function") {
        permitted = (await handle.requestPermission({ mode: "readwrite" })) === "granted";
      } else if (typeof handle.queryPermission === "function") {
        permitted = (await handle.queryPermission({ mode: "readwrite" })) === "granted";
      } else {
        permitted = true;
      }
    } catch (_) {
      permitted = false;
    }
    if (!permitted) {
      // Silent graceful fallback: let the user pick the folder again.
      await pickFolder();
      return;
    }
    await loadFolder(handle);
  }

  async function ensureWritePermission(handle) {
    const opts = { mode: "readwrite" };
    if (typeof handle.queryPermission === "function") {
      let st = await handle.queryPermission(opts);
      if (st === "granted") return true;
      if (typeof handle.requestPermission === "function") {
        st = await handle.requestPermission(opts);
        return st === "granted";
      }
      return false;
    }
    return true;
  }

  // ------------------------------------------------------------- progress UI
  function setScanProgress(label, countText, file) {
    ui.progressPanel.hidden = false;
    ui.progressPanel.classList.add("is-indeterminate");
    ui.progressLabel.textContent = label;
    ui.progressCount.textContent = countText || "—";
    ui.progressFile.textContent = file || "—";
    ui.progressFill.style.width = "";
    if (ui.progressTrack) ui.progressTrack.removeAttribute("aria-valuenow");
    const canCancel = state.status === "scanning";
    ui.cancelBtnMain.hidden = !canCancel;
    ui.cancelBtnMain.disabled = state.cancelRequested;
  }

  function setRunProgress(label, countText, file, pct) {
    ui.progressPanel.hidden = false;
    ui.progressPanel.classList.remove("is-indeterminate");
    ui.progressLabel.textContent = label;
    ui.progressCount.textContent = countText;
    ui.progressFile.textContent = file || "—";
    ui.progressFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    if (ui.progressTrack) {
      ui.progressTrack.setAttribute("aria-valuenow", String(Math.round(Math.max(0, Math.min(100, pct)))));
    }
    ui.cancelBtnMain.hidden = false;
    ui.cancelBtnMain.disabled = state.cancelRequested;
  }

  function hideProgress() {
    ui.progressPanel.hidden = true;
    ui.progressPanel.classList.remove("is-indeterminate");
    if (ui.progressTrack) ui.progressTrack.setAttribute("aria-valuenow", "0");
    ui.progressFill.style.width = "0%";
    ui.cancelBtnMain.hidden = true;
  }

  // ------------------------------------------------------------- preview
  function releasePreviewUrl() {
    if (previewUrl) {
      try { URL.revokeObjectURL(previewUrl); } catch (_) { /* ignore */ }
      previewUrl = null;
    }
    ui.previewImg.onload = null;
    ui.previewImg.onerror = null;
    ui.previewImg.removeAttribute("src");
  }

  function clearPreview() {
    previewToken++;
    if (previewTimer) { clearTimeout(previewTimer); previewTimer = 0; }
    releasePreviewUrl();
    ui.previewImg.hidden = true;
    ui.previewFrame.classList.remove("is-loading");
    ui.previewInfo.hidden = true;
    ui.pvStamp.hidden = true;
    ui.pvResultRow.hidden = true;
    ui.previewEmpty.hidden = false;
    ui.previewEmptyText.innerHTML = DEFAULT_PREVIEW_HTML;
  }

  function setActiveItem(id, opts = {}) {
    const prev = state.activeId;
    const refreshPreview = opts.preview !== false;
    if (prev === id) {
      if (refreshPreview) renderPreviewNow();
      return;
    }
    state.activeId = id;
    exifCollapsed = false;
    for (const rid of [prev, id]) {
      if (rid == null) continue;
      const on = rid === state.activeId;
      const tr = rowEl(rid);
      if (tr) tr.classList.toggle("is-active", on);
      const card = cardEl(rid);
      if (card) card.classList.toggle("is-active", on);
    }
    if (refreshPreview) {
      renderPreviewNow();
    } else {
      const it = itemById(id);
      if (it) {
        renderPreviewInfo(it);
        ensureExif(it);
      }
    }
    if (lb.open && lb.itemId !== id) { /* lightbox navigates explicitly */ }
    syncMobileBar();
  }

  function renderPreviewInfo(item) {
    if (!item) {
      ui.previewInfo.hidden = true;
      ui.pvStamp.hidden = true;
      ui.pvResultRow.hidden = true;
      return;
    }
    ui.previewInfo.hidden = false;
    ui.previewName.textContent = item.name;
    ui.previewPath.textContent = item.dirRel.length ? item.dirRel.join(" / ") : (state.importMode ? t("导入文件") : t("根目录"));
    ui.pvResult.classList.remove("is-good", "is-bad");
    ui.pvStamp.className = "preview-stamp";

    if (!item.meta) {
      ui.pvOrig.textContent = "—";
      ui.pvOut.textContent = "—";
      ui.pvFmt.textContent = "—";
      ui.pvFile.textContent = "—";
      if (item.status === "error") {
        ui.pvResultRow.hidden = false;
        ui.pvResult.textContent = t("无法读取：{err}", { err: item.error || t("未知错误") });
        ui.pvResult.classList.add("is-bad");
        ui.pvStamp.hidden = false;
        ui.pvStamp.textContent = t("无法读取");
        ui.pvStamp.classList.add("is-failed");
      } else {
        ui.pvResultRow.hidden = true;
        ui.pvStamp.hidden = true;
      }
      return;
    }

    const meta = item.meta;
    const pred = computeDims(meta.width, meta.height, settings);
    const outFmt = resolveOutFormat(meta.format, settings.format);
    const suffix = sanitizeSuffix(settings.suffix);
    const ext = formatExt(outFmt);
    const predictedName = `${baseName(item.name)}${suffix}.${ext}`;
    const done = item.status === "done" && item.result ? item.result : null;

    ui.pvOrig.textContent = `${meta.width} × ${meta.height}`;
    ui.pvOut.textContent = done
      ? `${done.meta.width_out} × ${done.meta.height_out}`
      : `${pred.w} × ${pred.h}`;
    ui.pvFmt.textContent = `${fmtLabel(meta.format)} → ${fmtLabel(done ? done.meta.format_out : outFmt)}`;
    ui.pvFile.textContent = done ? done.name : predictedName;

    if (done) {
      ui.pvResultRow.hidden = false;
      const eng = done.meta && done.meta.engine === "native" ? t("原生") : "WASM";
      const fb = done.meta && done.meta.fallback ? t("（回退）") : "";
      ui.pvResult.textContent = t("已写入 {name} · {size} · {eng}{fb}", { name: done.name, size: formatBytes(done.sizeOut), eng, fb });
      ui.pvResult.classList.add("is-good");
      ui.pvStamp.hidden = false;
      ui.pvStamp.textContent = t("完成");
      ui.pvStamp.classList.add("is-done");
    } else if (item.status === "failed") {
      ui.pvResultRow.hidden = false;
      ui.pvResult.textContent = t("失败：{err}", { err: item.error || t("处理失败") });
      ui.pvResult.classList.add("is-bad");
      ui.pvStamp.hidden = false;
      ui.pvStamp.textContent = t("失败");
      ui.pvStamp.classList.add("is-failed");
    } else {
      ui.pvResultRow.hidden = true;
      ui.pvStamp.hidden = true;
    }
  }

  function showPreviewPlaceholder(text) {
    releasePreviewUrl();
    ui.previewImg.hidden = true;
    ui.previewEmpty.hidden = false;
    ui.previewEmptyText.textContent = text;
  }

  async function renderPreviewNow() {
    if (previewTimer) { clearTimeout(previewTimer); previewTimer = 0; }
    if (lb.open) {
      previewPendingAfterLightbox = true;
      return;
    }
    previewPendingAfterLightbox = false;
    lastPreviewSig = previewSignature();
    const token = ++previewToken;
    // Only the latest inspector preview is useful; stop stale worker jobs
    // (previously they kept decoding huge images after the user moved on).
    thumbPool.cancelByTag("inspector|");
    const item = state.activeId != null ? itemById(state.activeId) : null;
    renderPreviewInfo(item);
    ensureExif(item);

    if (!item) {
      ui.previewFrame.classList.remove("is-loading", "is-refining");
      releasePreviewUrl();
      ui.previewEmpty.hidden = false;
      ui.previewEmptyText.innerHTML = DEFAULT_PREVIEW_HTML;
      ui.previewImg.hidden = true;
      return;
    }
    if (!item.meta) {
      ui.previewFrame.classList.remove("is-loading", "is-refining");
      showPreviewPlaceholder(item.status === "error" ? t("无法预览此图片") : t("读取中…"));
      return;
    }

    const meta = item.meta;
    const useCanonical = isLargePreviewDims(meta.width, meta.height);
    if (useCanonical && item.thumbUrl) {
      // Show the grid thumbnail immediately as a low-res placeholder while
      // the single canonical preview decodes, but keep the "显影中" overlay
      // visible until the real preview image has loaded.
      const img = ui.previewImg;
      img.onload = null;
      img.onerror = null;
      releasePreviewUrl();
      img.src = item.thumbUrl;
      img.hidden = false;
      ui.previewEmpty.hidden = true;
      ui.previewFrame.classList.add("is-loading", "is-refining");
    } else {
      ui.previewFrame.classList.remove("is-refining");
      ui.previewFrame.classList.add("is-loading");
      ui.previewImg.hidden = true;
      ui.previewEmpty.hidden = true;
    }

    try {
      const pred = computeDims(meta.width, meta.height, settings);
      const outFmt = resolveOutFormat(meta.format, settings.format);
      const scale = Math.min(1, PREVIEW_MAX_SIDE / Math.max(pred.w, pred.h));
      const rw = Math.max(1, Math.round(pred.w * scale));
      const rh = Math.max(1, Math.round(pred.h * scale));
      let blob = null;
      if (useCanonical) {
        const canon = await ensureCanonicalPreview(item, "orig", { w: meta.width, h: meta.height });
        if (token !== previewToken) return;
        const reply = await thumbPool.requestRender(
          canon.blob, rw, rh, outFmt, hexToRgb(settings.background), PREVIEW_QUALITY, meta,
          `inspector|${token}`, 2
        );
        if (token !== previewToken) return;
        blob = reply && reply.blob;
      } else {
        const file = item.file || await item.fileHandle.getFile();
        item.file = file;
        if (token !== previewToken) return;
        // Generation runs on a worker: no createImageBitmap/canvas work on
        // the main thread, and preview jobs jump ahead of queued thumbnails.
        const reply = await thumbPool.requestPreview(
          file, rw, rh, outFmt, hexToRgb(settings.background), meta, `inspector|${token}`
        );
        if (token !== previewToken) return;
        blob = reply && reply.blob;
      }
      if (!blob) throw new Error(t("无法生成预览"));

      const url = URL.createObjectURL(blob);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = url;
      const img = ui.previewImg;
      img.onload = () => {
        if (token !== previewToken) return;
        ui.previewFrame.classList.remove("is-loading", "is-refining");
      };
      img.onerror = () => {
        if (token !== previewToken) return;
        ui.previewFrame.classList.remove("is-loading", "is-refining");
        showPreviewPlaceholder(t("无法预览此图片"));
      };
      img.src = url;
      img.hidden = false;
      ui.previewEmpty.hidden = true;
    } catch (err) {
      if (token !== previewToken) return;
      if (err && err.name === "AbortError") return;
      ui.previewFrame.classList.remove("is-loading", "is-refining");
      showPreviewPlaceholder(t("无法预览此图片：{err}", { err: friendlyError(err) }));
    }
  }

  function renderPreviewDebounced(delay = 120) {
    if (previewTimer) clearTimeout(previewTimer);
    if (state.activeId == null) { renderPreviewNow(); return; }
    if (delay <= 0) { renderPreviewNow(); return; }
    previewTimer = setTimeout(() => { previewTimer = 0; renderPreviewNow(); }, delay);
  }

  // ------------------------------------------------------------- EXIF inspector
  const TAG_LABELS = {
    254: t("子文件类型"), 255: t("子文件类型"), 256: t("图像宽度"), 257: t("图像高度"), 258: t("位深"), 259: t("压缩方式"),
    262: t("光度解释"), 270: t("图像描述"), 271: t("相机厂商"), 272: t("相机型号"), 273: t("条带偏移"), 274: t("方向"),
    277: t("每像素样本数"), 278: t("每行条带数"), 279: t("条带字节数"), 282: t("水平分辨率"), 283: t("垂直分辨率"),
    284: t("平面配置"), 296: t("分辨率单位"), 305: t("处理软件"), 306: t("修改时间"), 315: t("作者"), 317: t("预测器"),
    320: t("色彩表"), 322: t("瓦片宽度"), 323: t("瓦片高度"), 324: t("瓦片偏移"), 325: t("瓦片字节数"),
    330: t("子图像"), 338: t("额外样本"), 339: t("样本格式"), 513: t("JPEG 缩略图偏移"), 514: t("JPEG 缩略图长度"),
    529: t("YCbCr 系数"), 530: t("YCbCr 子采样"), 531: t("YCbCr 定位"), 532: t("参考黑白值"),
    33432: t("版权"), 33434: t("曝光时间"), 33437: t("光圈值"), 33723: t("IPTC 元数据"), 34377: t("Photoshop 信息"),
    34665: t("EXIF IFD 偏移"), 34850: t("曝光程序"), 34853: t("GPS IFD 偏移"), 34855: t("ISO 感光度"),
    34864: t("感光度类型"), 34865: t("标准输出感光度"), 34866: t("推荐曝光指数"), 34867: t("ISO 速度"),
    34868: t("ISO 速度纬度"), 34869: t("ISO 速度经度"), 36864: t("EXIF 版本"), 36867: t("拍摄时间"),
    36868: t("数字化时间"), 37121: t("组件配置"), 37122: t("压缩位/像素"), 37377: t("快门速度值"),
    37378: t("光圈值（APEX）"), 37379: t("亮度值"), 37380: t("曝光补偿"), 37381: t("最大光圈"),
    37382: t("主体距离"), 37383: t("测光模式"), 37384: t("光源"), 37385: t("闪光灯"), 37386: t("焦距"),
    37396: t("主体区域"), 37500: "MakerNote", 37510: t("用户注释"), 37520: t("亚秒（修改）"),
    37521: t("亚秒（拍摄）"), 37522: t("亚秒（数字化）"), 40960: t("FlashPix 版本"), 40961: t("色彩空间"),
    40962: t("有效像素宽"), 40963: t("有效像素高"), 40964: t("相关声音文件"), 40965: t("互操作 IFD 偏移"),
    41483: t("闪光能量"), 41484: t("空间频率响应"), 41486: t("焦距（35mm 等效）"), 41487: t("焦距（35mm）"),
    41488: t("焦距（35mm 胶片）"), 41492: t("主体位置"), 41493: t("曝光指数"), 41495: t("传感方式"),
    41728: t("文件来源"), 41729: t("场景类型"), 41730: t("CFA 模式"), 41985: t("自定义渲染"),
    41986: t("曝光模式"), 41987: t("白平衡"), 41988: t("数码变焦倍率"), 41989: t("35mm 等效焦距"),
    41990: t("场景拍摄类型"), 41991: t("增益控制"), 41992: t("对比度"), 41993: t("饱和度"), 41994: t("锐度"),
    41995: t("设备设置"), 41996: t("主体距离范围"), 41997: t("图像唯一 ID"), 42016: t("图像唯一 ID"),
    42032: t("相机所有者"), 42033: t("机身序列号"), 42034: t("镜头规格"), 42035: t("镜头厂商"),
    42036: t("镜头型号"), 42037: t("镜头序列号"), 42080: "Gamma",
    0: t("GPS 版本"), 1: t("纬度方向"), 2: t("纬度"), 3: t("经度方向"), 4: t("经度"), 5: t("海拔方向"),
    6: t("海拔"), 7: t("GPS 时间"), 8: t("GPS 卫星"), 9: t("GPS 状态"), 10: t("测量模式"), 11: t("精度因子"),
    12: t("速度方向"), 13: t("速度"), 14: t("移动方向参考"), 15: t("移动方向"), 16: t("图像方向参考"),
    17: t("图像方向"), 18: t("地图基准"), 19: t("目标纬度方向"), 20: t("目标纬度"), 21: t("目标经度方向"),
    22: t("目标经度"), 23: t("目标方位参考"), 24: t("目标方位"), 25: t("目标距离参考"), 26: t("目标距离"),
    27: t("处理方式"), 28: t("区域信息"), 29: t("GPS 日期"), 30: t("差分校正"), 31: t("水平定位误差"),
    90001: t("纬度（十进制度）"), 90002: t("经度（十进制度）"),
  };
  const EXIF_GROUP_DEFS = [
    { key: "camera", title: t("相机与镜头") },
    { key: "exposure", title: t("曝光与色彩") },
    { key: "time", title: t("时间记录") },
    { key: "image", title: t("图像信息") },
    { key: "gps", title: t("GPS 位置") },
    { key: "other", title: t("其他 EXIF") },
  ];
  const EXIF_CAMERA_IDS = new Set([271, 272, 42032, 42033, 42034, 42035, 42036, 42037]);
  const EXIF_EXPOSURE_IDS = new Set([
    33434, 33437, 34850, 34855, 34864, 34865, 34866, 34867, 34868, 34869,
    37377, 37378, 37379, 37380, 37381, 37382, 37383, 37384, 37385, 37386, 37396,
    41483, 41484, 41486, 41487, 41488, 41492, 41493, 41495, 41728, 41729, 41730,
    41985, 41986, 41987, 41988, 41989, 41990, 41991, 41992, 41993, 41994, 41995, 41996, 41997, 42016,
  ]);
  const EXIF_TIME_IDS = new Set([306, 36867, 36868, 37520, 37521, 37522, 36880, 36881, 36882]);

  function exifGroupKey(field) {
    const id = Number(field.id);
    const tag = String(field.tag || "");
    if (id === 90001 || id === 90002) return "gps";
    if (/^GPS/i.test(tag)) return "gps";
    if (id >= 0 && id <= 31) return "gps";
    if (EXIF_CAMERA_IDS.has(id)) return "camera";
    if (EXIF_EXPOSURE_IDS.has(id)) return "exposure";
    if (EXIF_TIME_IDS.has(id)) return "time";
    if (id === 274) return "image";
    if ((id >= 254 && id <= 700) || id === 33432 || id === 33723 || id === 34377 || id === 34665 || id === 34853 || id === 40960 || id === 40961 || id === 40962 || id === 40963 || id === 40964 || id === 40965 || id === 36864 || id === 37121 || id === 37122 || id === 37510) return "image";
    return "other";
  }

  function exifValueText(item, field) {
    let val = String(field.value ?? "");
    if (Number(field.id) === 274) {
      let n = Number.parseInt(val, 10);
      if (!(n >= 1 && n <= 8)) n = item && item.meta ? item.meta.orientation : 0;
      if (n >= 1 && n <= 8) val = `${n} · ${ORIENT_LABELS[n] || t("方向")}`;
    }
    return val;
  }

  function exifFileGroupHtml(item) {
    const meta = item.meta;
    const rows = [];
    const add = (label, value) => { if (value !== "" && value != null) rows.push(`<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`); };
    add(t("文件名"), item.name);
    add(t("路径"), item.dirRel.length ? item.dirRel.join(" / ") : (state.importMode ? t("导入文件") : t("根目录")));
    add(t("输入格式"), fmtLabel(meta.format));
    add(t("原始尺寸"), `${meta.width} × ${meta.height} px (${(meta.pixels / 1e6).toFixed(2)} MP)`);
    add(t("文件大小"), formatBytes(item.size));
    add(t("EXIF 方向"), `${meta.orientation || 1} · ${ORIENT_LABELS[meta.orientation || 1] || t("正常")}`);
    const pred = computeDims(meta.width, meta.height, settings);
    const predFmt = resolveOutFormat(meta.format, settings.format);
    add(t("输出规则"), `${pred.w} × ${pred.h} px · ${fmtLabel(predFmt)}`);
    if (item.status === "done" && item.result) {
      add(t("输出文件"), item.result.name);
      add(t("输出尺寸"), `${item.result.meta.width_out} × ${item.result.meta.height_out} px`);
      add(t("输出大小"), formatBytes(item.result.sizeOut));
      const eng = item.result.meta.engine === "native" ? t("浏览器原生") : "WASM Lanczos3";
      add(t("处理引擎"), `${eng}${item.result.meta.fallback ? t("（原生失败已回退）") : ""}${item.result.elapsedMs ? ` · ${Math.round(item.result.elapsedMs)} ms` : ""}`);
    } else if (item.status === "failed") {
      add(t("处理结果"), t("失败：{err}", { err: item.error || t("处理失败") }));
    }
    return `<div class="exif-group is-file"><h4>${esc(t("文件信息"))}</h4><dl class="exif-list">${rows.join("")}</dl></div>`;
  }

  function renderExifPanel(item) {
    if (!ui.exifBody) return;
    if (exifRenderItemId !== (item ? item.id : null)) {
      exifRenderItemId = item ? item.id : null;
      exifCollapsed = false;
    }
    if (!item || !item.meta) {
      ui.exifBody.innerHTML = `<p class="exif-empty">${item && item.status === "error" ? t("无法读取此文件的元数据") : t("点选任意图片查看完整 EXIF 元数据")}</p>`;
      ui.exifToggle.hidden = true;
      ui.exifNote.textContent = "";
      return;
    }
    const parts = [exifFileGroupHtml(item)];
    const ex = item.exif;
    let hasFields = false;
    let skippedMaker = false;
    if (!ex || ex.state === "loading") {
      parts.push(`<div class="exif-loading"><i class="spinner"></i>${t("正在读取 EXIF 元数据…")}</div>`);
      ui.exifNote.textContent = t("正在本机解析 EXIF，不会上传图片。");
    } else if (ex.state === "error") {
      parts.push(`<div class="exif-error">${t("读取 EXIF 失败：{err}", { err: esc(ex.error || t("未知错误")) })}</div>`);
      ui.exifNote.textContent = t("输出文件仍会剥离全部元数据。");
    } else {
      const data = ex.data || {};
      skippedMaker = !!data.skippedMakerNote;
      const fields = Array.isArray(data.fields) ? data.fields : [];
      hasFields = fields.length > 0;
      if (!data.ok) {
        parts.push(`<div class="exif-error">${t("读取 EXIF 失败：{err}", { err: esc(data.error || t("未知错误")) })}</div>`);
      } else if (!data.present || !fields.length) {
        parts.push(`<div class="exif-empty exif-meta">${t("未发现可读取的 EXIF 元数据（PNG / WebP 或该文件不含 EXIF）。")}</div>`);
      } else {
        const buckets = new Map(EXIF_GROUP_DEFS.map((g) => [g.key, []]));
        for (const f of fields) {
          if (!f || typeof f !== "object") continue;
          const val = exifValueText(item, f);
          if (!val) continue;
          const key = exifGroupKey(f);
          buckets.get(key).push({ f, val });
        }
        for (const def of EXIF_GROUP_DEFS) {
          const rows = buckets.get(def.key);
          if (!rows || !rows.length) continue;
          const html = rows.map(({ f, val }) => {
            const id = Number(f.id);
            const rawTag = String(f.tag || "");
            const label = TAG_LABELS[id] || (/^Tag\(/.test(rawTag) ? t("标签 #{id}", { id }) : rawTag) || t("标签 #{id}", { id });
            return `<div class="exif-row"><dt title="${esc(rawTag)} (#${id})">${esc(label)}</dt><dd>${esc(val)}</dd></div>`;
          }).join("");
          parts.push(`<div class="exif-group is-exif" data-group="${def.key}"><h4>${esc(def.title)}<span>${rows.length}</span></h4><dl class="exif-list">${html}</dl></div>`);
        }
      }
      if (hasFields) {
        ui.exifNote.textContent = t("共 {n} 项 EXIF 字段。输出文件始终剥离 EXIF / GPS 等全部元数据，不会保留以上信息。{skip}", {
          n: fields.length,
          skip: skippedMaker ? t(" MakerNote 已跳过。") : "",
        });
      } else {
        ui.exifNote.textContent = t("未发现 EXIF 字段。输出文件仍会剥离全部元数据。{skip}", {
          skip: skippedMaker ? t(" MakerNote 已跳过。") : "",
        });
      }
    }
    if (ex && ex.state === "loading") hasFields = false;
    ui.exifToggle.hidden = !hasFields;
    ui.exifToggle.textContent = exifCollapsed ? t("展开") : t("收起");
    ui.exifBody.classList.toggle("is-collapsed", exifCollapsed);
    ui.exifBody.innerHTML = parts.join("");
  }

  function exifCacheKey(item) {
    const m = item.meta || {};
    return `${EXIF_CACHE_VERSION}|${cacheFolderKey(item)}|${item.relPath}|${item.size || 0}|${itemMtime(item)}|${m.width || 0}x${m.height || 0}`;
  }

  async function ensureExif(item) {
    if (!item || !item.meta) { renderExifPanel(item); return; }
    if (item.exif && (item.exif.state === "loading" || item.exif.state === "done" || item.exif.state === "error")) {
      renderExifPanel(item);
      return;
    }
    const cacheGen = cacheGeneration;
    item.exif = { state: "loading" };
    renderExifPanel(item);
    const key = exifCacheKey(item);
    try {
      const cached = await idbGet("exif", key);
      if (cached && cached.data) {
        item.exif = { state: "done", data: cached.data };
        state.exifHits++;
        const now = Date.now();
        if (cacheGen === cacheGeneration && !cacheClearing && now - (Number(cached.lastUsed) || 0) > CACHE_TOUCH_INTERVAL_MS) {
          idbPutCached("exif", { ...cached, lastUsed: now }, key).catch(() => {});
        }
        if (state.activeId === item.id) renderExifPanel(item);
        if (lb.open && lb.itemId === item.id) refreshLightboxMeta();
        return;
      }
      const file = item.file || await item.fileHandle.getFile();
      item.file = file;
      const len = Math.min(file.size || EXIF_BYTES, EXIF_BYTES);
      const head = await file.slice(0, len).arrayBuffer();
      let data;
      if (!head.byteLength) {
        data = { ok: true, present: false, fields: [], skippedMakerNote: false, reason: t("空文件") };
      } else {
        const reply = await workerClient.request("exif", { bytes: head }, [head]);
        data = reply.meta;
        if (!data || typeof data !== "object") throw new Error(t("EXIF 返回为空"));
        if (!data.ok) throw new Error(data.error || t("EXIF 解析失败"));
      }
      item.exif = { state: "done", data };
      let exifBytes = 0;
      try { exifBytes = JSON.stringify(data).length; } catch (_) { exifBytes = 0; }
      const saved = cacheGen === cacheGeneration && !cacheClearing
        ? await idbPutCached("exif", { key, data, bytes: exifBytes, lastUsed: Date.now() }, key)
        : false;
      if (saved) {
        if (cacheMaintenancePromise) {
          try { await cacheMaintenancePromise; } catch (_) { /* ignore */ }
          if (cacheStatsLoaded) await recountCacheStats();
        } else if (cacheStatsLoaded) {
          cacheStats.exifCount += 1;
          cacheStats.exifBytes += exifBytes;
          updateCacheUI();
        }
      }
    } catch (err) {
      item.exif = { state: "error", error: friendlyError(err) };
    }
    if (state.activeId === item.id) renderExifPanel(item);
    if (lb.open && lb.itemId === item.id) refreshLightboxMeta();
  }

  // ------------------------------------------------------------- processing
  let wakeRun = null;
  let wakePixelsGlobal = null;

  function nowMs() {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  function cancelScan() {
    if (state.status !== "scanning") return;
    state.cancelRequested = true;
    state.scanSeq++;
    scanUi.cancel();
    const hadItems = state.items.length > 0;
    for (const it of state.items) {
      if (it.status === "inspecting") {
        it.status = "error";
        it.meta = null;
        it.selectable = false;
        it.selected = false;
        it.error = t("扫描已取消");
      }
    }
    state.status = "ready";
    hideProgress();
    if (hadItems) {
      applyView({ animate: false });
    } else {
      ui.gridWrap.hidden = true;
      ui.tableWrap.hidden = true;
      ui.emptyState.hidden = false;
      gridRenderGen++;
      disconnectThumbObserver();
      if (ui.thumbGrid.firstChild) ui.thumbGrid.innerHTML = "";
      if (ui.fileRows.firstChild) ui.fileRows.innerHTML = "";
    }
    renderEmptyModeUI();
    renderSettings();
    refreshStats();
    renderPreviewNow();
    toast(t("扫描已取消"), "info", 2400);
  }

  function requestCancel() {
    if (state.status === "scanning") { cancelScan(); return; }
    if (state.status !== "processing" || state.cancelRequested) return;
    state.cancelRequested = true;
    ui.progressLabel.textContent = t("正在停止（当前图片完成后停止）…");
    ui.cancelBtn.disabled = true;
    ui.cancelBtnMain.disabled = true;
    ui.startLabel.textContent = t("正在停止…");
    if (wakeRun) { try { wakeRun(); } catch (_) { /* ignore */ } }
    if (wakePixelsGlobal) { try { wakePixelsGlobal(); } catch (_) { /* ignore */ } }
  }

  async function pickUniqueName(dir, base, ext) {
    for (let i = 0; i < 10000; i++) {
      const name = i === 0 ? `${base}.${ext}` : `${base}_${i}.${ext}`;
      let exists = false;
      try {
        await dir.getFileHandle(name);
        exists = true;
      } catch (err) {
        if (err && err.name === "NotFoundError") return name;
        if (err && (err.name === "TypeMismatchError" || err.name === "InvalidModificationError")) exists = true;
        else throw err;
      }
      if (!exists) return name;
    }
    throw new Error(t("无法找到可用的输出文件名"));
  }

  function outputLocationText(s, subName) {
    return s.outputMode === "subfolder"
      ? t("子文件夹 <b>{name}/</b>", { name: esc(subName) })
      : t("原文件夹（同名自动追加序号）");
  }

  async function startProcessing() {
    if (isBusy()) return;
    flushSettingsCommit();
    const importMode = !!state.importMode;
    if (!importMode && !state.dirHandle) return;
    const validation = validateSettings();
    if (validation) { toast(validation, "error"); return; }
    const targets = state.items.filter((i) => i.selectable && i.selected);
    if (!targets.length) { toast(t("请先勾选至少一张图片"), "error"); return; }

    // Lock the UI synchronously so a double click cannot start two runs, then
    // make the permission prompt the very first await inside the click gesture.
    state.status = "starting";
    renderSettings();

    if (!importMode) {
      let permitted = false;
      try {
        permitted = await ensureWritePermission(state.dirHandle);
      } catch (err) {
        state.status = "ready";
        renderSettings();
        toast(t("无法获取写入权限：{err}", { err: friendlyError(err) }), "error", 5200);
        return;
      }
      if (!permitted) {
        state.status = "ready";
        renderSettings();
        toast(t("没有写入权限，无法输出文件。请在浏览器弹窗中允许编辑文件后重试。"), "error", 5600);
        return;
      }
    }

    const runSettings = { ...settings };
    const options = buildWorkerOptions(runSettings);
    const suffix = sanitizeSuffix(runSettings.suffix);
    const subMode = !importMode && runSettings.outputMode === "subfolder";
    const subName = subMode ? sanitizeSubfolder(runSettings.subfolder) : "";

    state.status = "processing";
    state.cancelRequested = false;
    preparedShare = null;
    lastSummary = null;
    ui.summaryBanner.hidden = true;
    const resetItems = [];
    for (const it of state.items) {
      const isTarget = it.selectable && it.selected;
      // Unticked items from an earlier run must lose their stale results too;
      // otherwise the summary/export helpers would mix old outputs into the
      // current run.
      if (isTarget || it.status === "done" || it.status === "failed" || it.status === "working") {
        it.status = "idle";
        it.error = null;
        it.result = null;
        it.resultBlob = null;
        it.engineHintText = "";
        resetItems.push(it);
      }
    }
    renderSettings();
    // Patch the existing cards/rows instead of rebuilding the whole wall just
    // to reset a few status badges.
    if (settings.view === "list") {
      for (const it of resetItems) updateRow(it);
    } else {
      for (const it of resetItems) patchCard(it);
    }
    setRunProgress(importMode ? t("准备处理…") : t("准备写入…"), `0 / ${targets.length}`, targets[0].name, 0);

    let subRoot = null;
    if (subMode) {
      try {
        subRoot = await state.dirHandle.getDirectoryHandle(subName, { create: true });
      } catch (err) {
        state.status = "ready";
        hideProgress();
        renderSettings();
        toast(t("无法创建子文件夹：{err}", { err: friendlyError(err) }), "error", 5200);
        return;
      }
    }
    const dirCache = new Map();
    if (subRoot) dirCache.set("", subRoot);
    const resolveSubDir = async (relParts) => {
      const key = relParts.join("/");
      if (dirCache.has(key)) return dirCache.get(key);
      const parent = await resolveSubDir(relParts.slice(0, -1));
      const dir = await parent.getDirectoryHandle(relParts[relParts.length - 1], { create: true });
      dirCache.set(key, dir);
      return dir;
    };

    // Import mode has no real directory to collide against, so names are made
    // unique inside the batch instead.
    const usedNames = new Set();
    const uniqueNameInBatch = (base, ext) => {
      let name = `${base}.${ext}`;
      let n = 1;
      while (usedNames.has(name.toLowerCase())) {
        name = `${base}_${n}.${ext}`;
        n++;
      }
      usedNames.add(name.toLowerCase());
      return name;
    };

    const total = targets.length;
    const outcomes = new Array(total).fill(null);
    const started = new Set();
    let nextIdx = 0;
    const waiters = [];
    // Broadcast: with a single waiter slot, a completion arriving while the
    // main loop is busy writing a file could be lost forever.
    const wake = () => {
      const pending = waiters.splice(0);
      for (const resolve of pending) resolve();
    };
    wakeRun = wake;

    // Cap decoded pixels in flight: four simultaneous 100 MP images can reach
    // several GB. Huge images are effectively serialized by this budget.
    let inflightPixels = 0;
    const pixelWaiters = [];
    const wakePixels = () => {
      const waiting = pixelWaiters.splice(0);
      for (const resolve of waiting) resolve();
    };
    wakePixelsGlobal = wakePixels;

    // Workers decode/encode in parallel; the main loop below commits results in
    // item order so naming (_1, _2 …) and progress stay deterministic.
    const runWorker = async () => {
      for (;;) {
        if (state.cancelRequested) return;
        const idx = nextIdx++;
        if (idx >= total) return;
        const item = targets[idx];
        let acquired = false;
        let px = 0;
        let outcome = null;
        try {
          const meta = item.meta;
          // Budget on OUTPUT pixels: a 36 MP source resized to a 1920 edge is
          // only ~2 MP. Budgeting on source pixels accidentally serialised
          // every real photo in the user's directory.
          const pred = computeDims(meta.width, meta.height, runSettings);
          px = Math.max(0, pred.w * pred.h);
          while (inflightPixels > 0 && inflightPixels + px > INFLIGHT_PIXEL_BUDGET && !state.cancelRequested) {
            await new Promise((resolve) => { pixelWaiters.push(resolve); });
          }
          if (state.cancelRequested) return;
          inflightPixels += px;
          acquired = true;
          // Only claim the slot once the pixel budget is actually held. If
          // cancellation happens while waiting, the main loop must be free to
          // break instead of waiting forever for an outcome nobody will write.
          started.add(idx);
          const outFmt = resolveOutFormat(meta.format, runSettings.format);
          const useNative = canUseNative(item, outFmt, runSettings);
          item.status = "working";
          item.error = null;
          item.result = null;
          item.resultBlob = null;
          item.engineHintText = useNative ? t("原生引擎处理中…") : t("WASM Lanczos3 处理中…");
          updateRow(item);
          const t0 = nowMs();
          const file = item.file || await item.fileHandle.getFile();
          item.file = file;
          let reply;
          if (useNative) {
            const native = {
              format_in: meta.format,
              format_out: outFmt,
              width_in: meta.width,
              height_in: meta.height,
              width_out: pred.w,
              height_out: pred.h,
              orientation: meta.orientation || 1,
              resized: pred.w !== meta.width || pred.h !== meta.height,
              quality: runSettings.quality,
              background: hexToRgb(runSettings.background),
            };
            reply = await workerClient.request("process", {
              file, options, native,
              sourcePixels: Math.max(0, Number(meta.width) || 0) * Math.max(0, Number(meta.height) || 0),
              sourceFormat: String(meta.format || ""),
              sourceProgressive: !!meta.progressive,
              fileSize: Number(file.size) || 0,
            });
          } else {
            reply = await workerClient.request("process", {
              file, options,
              sourcePixels: Math.max(0, Number(meta.width) || 0) * Math.max(0, Number(meta.height) || 0),
              sourceFormat: String(meta.format || ""),
              sourceProgressive: !!meta.progressive,
              fileSize: Number(file.size) || 0,
            });
          }
          const rmeta = reply.meta;
          if (!rmeta || !rmeta.ok) throw coreErrorFromMeta(rmeta, t("处理失败"));
          const outBytes = reply.bytes;
          if (!(outBytes instanceof ArrayBuffer)) throw new Error(t("处理结果为空"));
          outcome = { ok: true, bytes: outBytes, meta: rmeta, elapsedMs: nowMs() - t0 };
        } catch (err) {
          outcome = {
            ok: false,
            error: friendlyError(err),
            errorCode: err && err.code,
            errorArgs: err && err.args,
          };
        } finally {
          // Never leave other workers waiting on a pixel slot that this
          // iteration took. This was the "everything stuck at 处理中" bug.
          if (acquired) {
            inflightPixels = Math.max(0, inflightPixels - px);
            acquired = false;
          }
          wakePixels();
        }
        outcomes[idx] = outcome;
        wake();
      }
    };

    const workerCount = Math.max(1, Math.min(desiredPoolSize(), total));
    const workers = Array.from({ length: workerCount }, () => runWorker());

    let ok = 0, failed = 0, processed = 0, cancelled = false;
    let fatalRunError = null;
    try {
    for (let i = 0; i < total; i++) {
      const item = targets[i];
      while (!outcomes[i]) {
        if (state.cancelRequested && !started.has(i)) { cancelled = true; break; }
        await new Promise((resolve) => { waiters.push(resolve); });
      }
      if (cancelled) break;
      const outcome = outcomes[i];
      // Release the raw result buffer as soon as this item is committed so a
      // large batch does not pin every output ArrayBuffer until the end.
      outcomes[i] = null;
      if (outcome.ok) {
        try {
          const ext = formatExt(outcome.meta.format_out);
          const base = baseName(item.name) + suffix;
          if (importMode) {
            const outName = uniqueNameInBatch(base, ext);
            const blob = new Blob([outcome.bytes], { type: MIME_OUT[outcome.meta.format_out] || "application/octet-stream" });
            item.resultBlob = blob;
            bumpResultEpoch(item);
            item.result = {
              name: outName,
              dirRel: [],
              sizeOut: outcome.bytes.byteLength,
              meta: outcome.meta,
              blob,
              elapsedMs: outcome.elapsedMs,
            };
          } else {
            const outDir = subMode ? await resolveSubDir(item.dirRel) : item.dirHandle;
            const outName = await pickUniqueName(outDir, base, ext);
            const outHandle = await outDir.getFileHandle(outName, { create: true });
            const writable = await outHandle.createWritable();
            try {
              await writable.write(new Uint8Array(outcome.bytes));
              await writable.close();
            } catch (writeErr) {
              try { await writable.abort(); } catch (_) { /* ignore */ }
              throw writeErr;
            }
            bumpResultEpoch(item);
            item.result = {
              name: outName,
              dirRel: subMode ? [...item.dirRel] : [],
              sizeOut: outcome.bytes.byteLength,
              meta: outcome.meta,
              elapsedMs: outcome.elapsedMs,
              fileHandle: outHandle,
            };
          }
          item.status = "done";
          ok++;
        } catch (err) {
          item.status = "failed";
          item.error = friendlyError(err);
          item.result = null;
          item.resultBlob = null;
          failed++;
        }
      } else {
        item.status = "failed";
        item.error = outcome.error || t("处理失败");
        item.result = null;
        item.resultBlob = null;
        failed++;
      }
      item.engineHintText = "";
      processed++;
      updateRow(item);
      if (state.activeId === item.id) renderPreviewInfo(item);
      if (lb.open && lb.itemId === item.id) refreshLightboxMeta();
      setRunProgress(
        state.cancelRequested ? t("正在停止…") : t("正在处理图片…"),
        `${processed} / ${total}`,
        item.name,
        (processed / total) * 100
      );
    }
    } catch (err) {
      // Without this guard a single unexpected error after the first file left
      // state.status = "processing" forever while workers kept marking the
      // remaining items "working" — the reported permanent stall.
      fatalRunError = err;
      state.cancelRequested = true;
      cancelled = true;
      // Wake pixel waiters BEFORE joining workers: a worker parked on
      // pixelWaiters would otherwise keep Promise.all pending forever.
      wakePixels();
      wake();
    }
    if (fatalRunError) {
      await Promise.all(workers).catch(() => { /* ignore secondary errors */ });
      outcomes.fill(null);
      for (const it of targets) {
        if (it.status === "working" && !it.result) {
          it.status = "failed";
          it.error = t("处理已中断");
          it.engineHintText = "";
          updateRow(it);
        }
      }
      wakeRun = null;
      wakePixelsGlobal = null;
      wakePixels();
      state.status = "ready";
      state.cancelRequested = false;
      hideProgress();
      renderSettings();
      refreshStats();
      toast(t("处理中断：{err}", { err: friendlyError(fatalRunError) }), "error", 6000);
      return;
    }
    if (state.cancelRequested && processed < total) cancelled = true;
    await Promise.all(workers).catch(() => { /* workers only reject on unexpected errors */ });
    outcomes.fill(null);
    wakeRun = null;
    wakePixelsGlobal = null;
    wakePixels();

    // Workers may have claimed higher-index items while the commit loop
    // stopped at an unstarted index on cancel. Their in-memory outcomes were
    // discarded above (nothing was written yet); put those rows back to idle
    // instead of leaving them stuck on "working" forever.
    for (const it of targets) {
      if (it.status === "working" && !it.result) {
        it.status = "idle";
        it.error = null;
        it.engineHintText = "";
        if (settings.view === "list") updateRow(it);
        else patchCard(it);
      }
    }

    const skipped = total - processed;
    state.status = "ready";
    state.cancelRequested = false;
    hideProgress();
    ui.fileRows.classList.add("no-row-anim");
    ui.thumbGrid.classList.add("no-row-anim");
    renderSettings();
    refreshStats();
    if (state.activeId != null) renderPreviewInfo(itemById(state.activeId));
    if (lb.open) refreshLightboxMeta();

    let stamp, text, opts = {};
    if (importMode) {
      const tail = ok > 0 ? t("点击「下载 ZIP」保存到本机，或使用系统分享。") : "";
      if (cancelled) {
        stamp = t("已停止");
        text = t("已停止：成功 <b>{ok}</b> 张，失败 <b>{failed}</b> 张，跳过 <b>{skipped}</b> 张。{tail}", {
          ok, failed, skipped,
          tail: ok > 0 ? t("已处理的结果仍可导出。") : "",
        });
      } else if (failed > 0) {
        stamp = ok > 0 ? t("部分完成") : t("处理失败");
        text = t("成功 <b>{ok}</b> 张，失败 <b>{failed}</b> 张。{tail}", { ok, failed, tail });
      } else {
        stamp = t("完成");
        text = t("成功处理 <b>{ok}</b> 张图片。{tail}", { ok, tail });
      }
      opts = { actions: true };
    } else {
      const where = outputLocationText(runSettings, subName);
      if (cancelled) {
        stamp = t("已停止");
        text = t("已停止：成功 <b>{ok}</b> 张，失败 <b>{failed}</b> 张，跳过 <b>{skipped}</b> 张。已完成的文件保留在{where}。", { ok, failed, skipped, where });
      } else if (failed > 0) {
        stamp = ok > 0 ? t("部分完成") : t("处理失败");
        text = t("成功 <b>{ok}</b> 张，失败 <b>{failed}</b> 张。输出位置：{where}。", { ok, failed, where });
      } else {
        stamp = t("完成");
        text = t("成功处理 <b>{ok}</b> 张图片，已写入{where}。", { ok, where });
      }
    }
    showSummary(stamp, text, opts);
    updateSummaryActions();
    if (failed > 0 || cancelled) toast(t("处理结束：成功 {ok} 张，失败 {failed} 张{extra}", { ok, failed, extra: cancelled ? t("，跳过 {n} 张", { n: skipped }) : "" }), failed > 0 ? "error" : "info", 5200);
    else toast(importMode ? t("全部完成：{ok} 张图片已生成，可下载或分享", { ok }) : t("全部完成：{ok} 张图片已保存", { ok }), "success", 3600);
  }

  // ------------------------------------------------------------ ZIP export
  const ZIP_CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(u8) {
    let c = 0xffffffff;
    for (let i = 0; i < u8.length; i++) c = ZIP_CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function zipDosStamp(d) {
    const year = Math.max(1980, d.getFullYear());
    const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31);
    const date = (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
    return { time, date };
  }

  // Minimal store-only ZIP writer (UTF-8 names); images are already compressed,
  // so skipping deflate keeps this dependency-free and fast.
  function crc32Update(crc, u8) {
    let c = crc ^ 0xffffffff;
    for (let i = 0; i < u8.length; i++) c = ZIP_CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  async function blobCrc32(blob, onProgress, signal) {
    const CHUNK = 4 * 1024 * 1024;
    let crc = 0;
    let done = 0;
    const total = blob.size || 0;
    while (done < total) {
      if (signal && signal.aborted) { const e = new Error("Aborted"); e.name = "AbortError"; throw e; }
      const end = Math.min(total, done + CHUNK);
      const buf = new Uint8Array(await blob.slice(done, end).arrayBuffer());
      crc = crc32Update(crc, buf);
      done = end;
      if (onProgress) onProgress(done, total);
    }
    return crc;
  }

  function setU64(view, offset, value) {
    if (typeof view.setBigUint64 === "function") view.setBigUint64(offset, BigInt(Math.max(0, Math.floor(value))), true);
    else { const hi = Math.floor(value / 0x100000000); view.setUint32(offset, value >>> 0, true); view.setUint32(offset + 4, hi >>> 0, true); }
  }

  async function buildZipBlob(items, opts = {}) {
    const { onProgress, signal } = opts;
    const enc = new TextEncoder();
    const stamp = zipDosStamp(new Date());
    const entries = [];
    const parts = [];
    const used = new Set();
    // Snapshot every entry synchronously before the first await: callers may
    // otherwise mutate/clear item.result while blobs are being read.
    const snapshot = [];
    for (const item of items || []) {
      if (!item || !item.result || !item.result.blob) continue;
      snapshot.push({
        name: String(item.result.name || ""),
        dirRel: Array.isArray(item.result.dirRel) ? [...item.result.dirRel] : [],
        blob: item.result.blob,
      });
    }
    const totalBytes = snapshot.reduce((n, e) => n + (e.blob.size || 0), 0);
    let hashedBytes = 0;
    let off = 0;
    const ZIP64_LIMIT = 0xFFFFFFFF;
    // Assemble from Blob parts instead of one contiguous Uint8Array: a 500 MB
    // export no longer needs a second 500 MB allocation for the final buffer.
    for (const entry of snapshot) {
      if (signal && signal.aborted) { const e = new Error("Aborted"); e.name = "AbortError"; throw e; }
      const base = (entry.dirRel.length ? entry.dirRel.join("/") + "/" : "") + entry.name;
      let name = base;
      let n = 1;
      while (used.has(name.toLowerCase())) {
        const dot = base.lastIndexOf(".");
        name = dot > 0 ? `${base.slice(0, dot)}_${n}${base.slice(dot)}` : `${base}_${n}`;
        n++;
      }
      used.add(name.toLowerCase());
      const nameBytes = enc.encode(name);
      const size = entry.blob.size || 0;
      // CRC is computed incrementally in chunks so a huge file never needs a
      // full arrayBuffer() copy in memory.
      const crc = await blobCrc32(entry.blob, (d) => {
        if (onProgress) onProgress(hashedBytes + d, totalBytes);
      }, signal);
      hashedBytes += size;
      const needZip64Size = size >= ZIP64_LIMIT;
      const extraLocal = needZip64Size ? (() => {
        const ex = new Uint8Array(20);
        const ev = new DataView(ex.buffer);
        ev.setUint16(0, 0x0001, true);
        ev.setUint16(2, 16, true);
        setU64(ev, 4, size);
        setU64(ev, 12, size);
        return ex;
      })() : null;
      const local = new Uint8Array(30);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, needZip64Size ? 45 : 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint16(10, stamp.time, true);
      lv.setUint16(12, stamp.date, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, needZip64Size ? 0xFFFFFFFF : size, true);
      lv.setUint32(22, needZip64Size ? 0xFFFFFFFF : size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, extraLocal ? extraLocal.length : 0, true);
      parts.push(local, nameBytes);
      if (extraLocal) parts.push(extraLocal);
      parts.push(entry.blob);
      entries.push({ nameBytes, size, crc, offset: off });
      off += 30 + nameBytes.length + (extraLocal ? extraLocal.length : 0) + size;
    }
    const centralStart = off;
    for (const e of entries) {
      const needSize64 = e.size >= ZIP64_LIMIT;
      const needOffset64 = e.offset >= ZIP64_LIMIT;
      let extraLen = 0;
      if (needSize64 || needOffset64) {
        extraLen = 4 + (needSize64 ? 16 : 0) + (needOffset64 ? 8 : 0);
      }
      const central = new Uint8Array(46 + extraLen);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, (needSize64 || needOffset64) ? 45 : 20, true);
      cv.setUint16(6, (needSize64 || needOffset64) ? 45 : 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, stamp.time, true);
      cv.setUint16(14, stamp.date, true);
      cv.setUint32(16, e.crc, true);
      cv.setUint32(20, needSize64 ? 0xFFFFFFFF : e.size, true);
      cv.setUint32(24, needSize64 ? 0xFFFFFFFF : e.size, true);
      cv.setUint16(28, e.nameBytes.length, true);
      cv.setUint16(30, extraLen, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, needOffset64 ? 0xFFFFFFFF : e.offset, true);
      if (extraLen) {
        let p = 46;
        cv.setUint16(p, 0x0001, true);
        cv.setUint16(p + 2, extraLen - 4, true);
        p += 4;
        if (needSize64) { setU64(cv, p, e.size); p += 8; setU64(cv, p, e.size); p += 8; }
        if (needOffset64) { setU64(cv, p, e.offset); p += 8; }
      }
      parts.push(central, e.nameBytes);
      off += central.length + e.nameBytes.length;
    }
    const centralSize = off - centralStart;
    const needZip64End = entries.length >= 0xFFFF || centralStart >= ZIP64_LIMIT || centralSize >= ZIP64_LIMIT;
    if (needZip64End) {
      const z64 = new Uint8Array(56);
      const zv = new DataView(z64.buffer);
      zv.setUint32(0, 0x06064b50, true);
      setU64(zv, 4, 44);
      zv.setUint16(12, 45, true);
      zv.setUint16(14, 45, true);
      zv.setUint32(16, 0, true);
      zv.setUint32(20, 0, true);
      setU64(zv, 24, entries.length);
      setU64(zv, 32, entries.length);
      setU64(zv, 40, centralSize);
      setU64(zv, 48, centralStart);
      parts.push(z64);
      const loc = new Uint8Array(20);
      const lv = new DataView(loc.buffer);
      lv.setUint32(0, 0x07064b50, true);
      lv.setUint32(4, 0, true);
      setU64(lv, 8, off);
      lv.setUint32(16, 1, true);
      parts.push(loc);
      off += 76;
    }
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, needZip64End ? 0xFFFF : entries.length, true);
    ev.setUint16(10, needZip64End ? 0xFFFF : entries.length, true);
    ev.setUint32(12, needZip64End ? 0xFFFFFFFF : centralSize, true);
    ev.setUint32(16, needZip64End ? 0xFFFFFFFF : centralStart, true);
    ev.setUint16(20, 0, true);
    parts.push(end);
    return new Blob(parts, { type: "application/zip" });
  }

  function zipFileName() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `imgresizer-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.zip`;
  }

  function triggerDownload(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.rel = "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ } }, 30000);
  }

  function canShareZipFiles() {
    if (typeof navigator === "undefined" || typeof navigator.share !== "function" || typeof File !== "function") return false;
    if (typeof navigator.canShare !== "function") return true;
    try {
      const probe = new File([new Blob(["zip"], { type: "application/zip" })], "imgresizer.zip", { type: "application/zip" });
      return navigator.canShare({ files: [probe] });
    } catch (_) {
      return false;
    }
  }

  function shareSignature(done) {
    return done.map((i) => `${i.id}|${i.result ? i.result.name : ""}|${i.result ? Number(i.result.sizeOut) || 0 : 0}`).join("\n");
  }

  function updateSummaryActions() {
    const n = exportableDoneCount();
    if (ui.exportZipBtn) {
      ui.exportZipBtn.disabled = zipBusy || !n;
      ui.exportZipBtn.textContent = zipBusy ? t("打包中… {pct}%", { pct: zipProgress }) : t("下载 ZIP");
    }
    if (ui.shareZipBtn) ui.shareZipBtn.disabled = zipBusy || !n;
    syncExportEntry();
  }

  async function exportZip() {
    if (zipBusy) return;
    const done = state.items.filter((i) => i.status === "done" && i.result && i.result.blob);
    if (!done.length) { toast(t("还没有可导出的处理结果"), "error", 2800); return; }
    flushSettingsCommit();
    zipBusy = true;
    zipProgress = 0;
    zipAbort = typeof AbortController === "function" ? new AbortController() : null;
    renderSettings();
    updateSummaryActions();
    try {
      const blob = await buildZipBlob(done, {
        signal: zipAbort ? zipAbort.signal : undefined,
        onProgress: (doneBytes, totalBytes) => {
          zipProgress = totalBytes > 0 ? Math.min(100, Math.round((doneBytes / totalBytes) * 100)) : 0;
          updateSummaryActions();
        },
      });
      triggerDownload(blob, zipFileName());
      toast(t("已导出 ZIP：{n} 张图片", { n: done.length }), "success", 3200);
    } catch (err) {
      if (!err || err.name !== "AbortError") toast(t("导出失败：{err}", { err: friendlyError(err) }), "error", 4200);
    } finally {
      zipBusy = false;
      zipAbort = null;
      zipProgress = 0;
      renderSettings();
      updateSummaryActions();
    }
  }

  async function shareZip() {
    if (zipBusy) return;
    const done = state.items.filter((i) => i.status === "done" && i.result && i.result.blob);
    if (!done.length) { toast(t("还没有可导出的处理结果"), "error", 2800); return; }
    // Probe share support with a tiny placeholder before packing anything, so
    // unsupported environments bail out immediately without building a ZIP.
    if (!canShareZipFiles()) {
      toast(t("当前环境不支持分享 ZIP 文件，请改用「下载 ZIP」"), "info", 3600);
      return;
    }
    flushSettingsCommit();
    const sig = shareSignature(done);
    let file = preparedShare && preparedShare.sig === sig ? preparedShare.file : null;
    zipBusy = true;
    zipProgress = 0;
    zipAbort = typeof AbortController === "function" ? new AbortController() : null;
    renderSettings();
    updateSummaryActions();
    try {
      if (!file) {
        const blob = await buildZipBlob(done, {
          signal: zipAbort ? zipAbort.signal : undefined,
          onProgress: (doneBytes, totalBytes) => {
            zipProgress = totalBytes > 0 ? Math.min(100, Math.round((doneBytes / totalBytes) * 100)) : 0;
            updateSummaryActions();
          },
        });
        file = new File([blob], zipFileName(), { type: "application/zip" });
        preparedShare = { sig, file };
        if (typeof navigator.canShare === "function" && !navigator.canShare({ files: [file] })) {
          preparedShare = null;
          toast(t("当前环境不支持分享 ZIP 文件，请改用「下载 ZIP」"), "info", 3600);
          return;
        }
      }
      await navigator.share({ files: [file], title: t("ImgResizer 导出") });
      toast(t("已通过系统分享导出"), "success", 2600);
    } catch (err) {
      if (!err || err.name !== "AbortError") {
        if (err && err.name === "NotAllowedError" && preparedShare && preparedShare.sig === sig) {
          // The ZIP is cached now; a second click shares it synchronously
          // while the user gesture is still fresh.
          toast(t("系统要求重新点击分享，请再次点击「分享」"), "info", 4200);
        } else {
          toast(t("分享失败：{err}", { err: friendlyError(err) }), "error", 4200);
        }
      }
    } finally {
      zipBusy = false;
      zipAbort = null;
      zipProgress = 0;
      renderSettings();
      updateSummaryActions();
    }
  }

  // -------------------------------------------------------------- lightbox
  const LB_MIN_SCALE = 0.04;
  const LB_MAX_SCALE = 16;

  // -------------------------------------------------------- WebGPU lightbox
  // Display-only renderer. No editing: the shader just samples one texture
  // into a transformed rectangle. Everything else (decode, cache, animation)
  // is orchestrated here so a missing GPU falls back to the original <img>.
  const gpuLb = (() => {
    let enabled = false;
    let failed = false;
    let initPromise = null;
    let device = null;
    let context = null;
    let pipeline = null;
    let uniformBuffer = null;
    let vertexBuffer = null;
    let bindLayout = null;
    let sampler = null;
    let maxTex = 8192;
    const MAX_LAYERS = 64;
    const UNIFORM_STRIDE = 256;
    let viewW = 1, viewH = 1, dpr = 1;
    let onLost = null;
    const cache = new Map();
    // GPU texture LRU budget: enough for base + viewport tile ring; shrank on
    // low-memory devices. Small images still fit their full texture here.
    const CACHE_BUDGET = (Number(typeof navigator !== "undefined" && navigator.deviceMemory) || 4) <= 4
      ? 128 * 1024 * 1024
      : 192 * 1024 * 1024;
    let cacheBytes = 0;
    let activeKey = null;
    // The currently displayed main texture (base / full image) must never be
    // evicted by tile uploads: zooming back out hides the tile layer and shows
    // this texture alone.
    let pinnedKey = null;

    const SHADER = `
struct Params { rect: vec4f, alpha: f32, pad0: f32, pad1: f32, pad2: f32, };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var picSampler: sampler;
@group(0) @binding(2) var picTexture: texture_2d<f32>;
struct VertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f, };
@vertex fn vertexMain(@location(0) pos: vec2f) -> VertexOut {
  var out: VertexOut;
  out.position = vec4f(
    mix(params.rect.x, params.rect.z, pos.x),
    mix(params.rect.y, params.rect.w, pos.y), 0.0, 1.0);
  out.uv = vec2f(pos.x, pos.y);
  return out;
}
@fragment fn fragmentMain(in: VertexOut) -> @location(0) vec4f {
  let c = textureSample(picTexture, picSampler, in.uv);
  let a = c.a * params.alpha;
  return vec4f(c.rgb * a, a);
}`;

    function disable() {
      enabled = false;
      failed = true;
      clear();
      try { ui.lbCanvas.hidden = true; ui.lbCanvas.classList.remove("is-visible"); } catch (_) { /* ignore */ }
      if (onLost) { const cb = onLost; onLost = null; try { cb(); } catch (_) { /* ignore */ } }
    }

    async function init() {
      if (enabled) return true;
      if (failed) return false;
      if (initPromise) return initPromise;
      initPromise = (async () => {
        if (typeof navigator === "undefined" || !navigator.gpu) return false;
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) return false;
        device = await adapter.requestDevice();
        maxTex = Math.max(2048, Math.min(8192, Number(adapter.limits.maxTextureDimension2D) || 8192));
        context = ui.lbCanvas.getContext("webgpu");
        if (!context) return false;
        const format = navigator.gpu.getPreferredCanvasFormat();
        context.configure({ device, format, alphaMode: "premultiplied" });
        const module = device.createShaderModule({ code: SHADER });
        bindLayout = device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 32 } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
          ],
        });
        pipeline = device.createRenderPipeline({
          layout: device.createPipelineLayout({ bindGroupLayouts: [bindLayout] }),
          vertex: {
            module,
            entryPoint: "vertexMain",
            buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }] }],
          },
          fragment: {
            module,
            entryPoint: "fragmentMain",
            targets: [{
              format,
              blend: {
                color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
              },
            }],
          },
          primitive: { topology: "triangle-list" },
        });
        uniformBuffer = device.createBuffer({ size: UNIFORM_STRIDE * MAX_LAYERS, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        vertexBuffer = device.createBuffer({ size: 48, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, mappedAtCreation: true });
        new Float32Array(vertexBuffer.getMappedRange()).set([
          0, 0, 1, 0, 0, 1,
          0, 1, 1, 0, 1, 1,
        ]);
        vertexBuffer.unmap();
        sampler = device.createSampler({
          magFilter: "linear", minFilter: "linear", mipmapFilter: "linear",
          addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge",
        });
        device.lost.then(() => { if (enabled || device) disable(); });
        enabled = true;
        return true;
      })().catch(() => {
        failed = true;
        enabled = false;
        return false;
      });
      return initPromise;
    }

    function setLostHandler(cb) { onLost = cb; }

    function resize(vw, vh, ratio) {
      if (!enabled) return;
      dpr = Math.max(1, Math.min(2, Number(ratio) || 1));
      viewW = Math.max(1, Math.round(vw * dpr));
      viewH = Math.max(1, Math.round(vh * dpr));
      if (ui.lbCanvas.width !== viewW) ui.lbCanvas.width = viewW;
      if (ui.lbCanvas.height !== viewH) ui.lbCanvas.height = viewH;
    }

    function clear() {
      for (const e of cache.values()) { try { e.texture.destroy(); } catch (_) { /* ignore */ } }
      cache.clear();
      cacheBytes = 0;
      activeKey = null;
      pinnedKey = null;
    }

    function setPinned(key) {
      pinnedKey = key || null;
    }

    function evict(keepKey) {
      // Always protect the active/pinned texture, and prefer keeping visible
      // tiles. If visible tiles alone exceed the budget, fall back to evicting
      // the least-recently-used visible tile instead of growing without bound.
      const mandatory = new Set([keepKey, activeKey, pinnedKey].filter(Boolean));
      const visible = new Set(lastFrameKeys);
      while (cacheBytes > CACHE_BUDGET && cache.size > 1) {
        let oldest = null;
        for (const e of cache.values()) {
          if (mandatory.has(e.key) || visible.has(e.key)) continue;
          if (!oldest || e.lastUsed < oldest.lastUsed) oldest = e;
        }
        if (!oldest) {
          for (const e of cache.values()) {
            if (mandatory.has(e.key)) continue;
            if (!oldest || e.lastUsed < oldest.lastUsed) oldest = e;
          }
        }
        if (!oldest) break;
        try { oldest.texture.destroy(); } catch (_) { /* ignore */ }
        cacheBytes = Math.max(0, cacheBytes - oldest.bytes);
        cache.delete(oldest.key);
      }
    }

    function get(key) {
      const e = cache.get(key);
      if (e) e.lastUsed = Date.now();
      return e || null;
    }

    function put(key, source, w, h) {
      if (!enabled || !device || w > maxTex || h > maxTex) return null;
      const old = cache.get(key);
      if (old) {
        try { old.texture.destroy(); } catch (_) { /* ignore */ }
        cacheBytes = Math.max(0, cacheBytes - old.bytes);
        cache.delete(key);
      }
      let texture;
      let bindGroup;
      try {
        texture = device.createTexture({
          size: [w, h, 1],
          format: "rgba8unorm",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
        });
        device.queue.copyExternalImageToTexture({ source }, { texture }, [w, h]);
        // Build the bind group inside the guarded block too: a failure here
        // must destroy the texture instead of leaking it.
        bindGroup = device.createBindGroup({
          layout: bindLayout,
          entries: [
            { binding: 0, resource: { buffer: uniformBuffer, size: 32 } },
            { binding: 1, resource: sampler },
            { binding: 2, resource: texture.createView() },
          ],
        });
      } catch (_) {
        if (texture) { try { texture.destroy(); } catch (_2) { /* ignore */ } }
        return null;
      }
      const entry = {
        key, texture, w, h, bytes: w * h * 4, lastUsed: Date.now(), bindGroup,
      };
      cache.set(key, entry);
      cacheBytes += entry.bytes;
      evict(key);
      return entry;
    }

    function blank() {
      if (!enabled || !context) return;
      try {
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [{
            view: context.getCurrentTexture().createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: "clear", storeOp: "store",
          }],
        });
        pass.end();
        device.queue.submit([encoder.finish()]);
      } catch (_) { /* device lost is handled by the lost handler */ }
    }

    // Keys of every layer drawn in the most recent frame. Eviction protects
    // all of them (not just the last one) so visible tiles never thrash.
    let lastFrameKeys = [];

    function renderLayers(layers) {
      if (!enabled || !context) return;
      if (!layers || !layers.length) { lastFrameKeys = []; blank(); return; }
      lastFrameKeys = [];
      for (const l of layers) {
        const e = l && l.entry;
        if (e && e.key) lastFrameKeys.push(e.key);
      }
      // The uniform buffer holds MAX_LAYERS parameter blocks. Draw in batches
      // instead of truncating when a zoomed-out viewport shows more tiles, so
      // every visible tile is rendered and protected by lastFrameKeys.
      try {
        for (let offset = 0; offset < layers.length; offset += MAX_LAYERS) {
          const batch = layers.slice(offset, offset + MAX_LAYERS);
          const count = batch.length;
          const params = new Float32Array(count * 64);
          for (let i = 0; i < count; i++) {
            const l = batch[i];
            const b = i * 64;
            params[b] = l.rect[0];
            params[b + 1] = l.rect[1];
            params[b + 2] = l.rect[2];
            params[b + 3] = l.rect[3];
            params[b + 4] = l.alpha;
          }
          device.queue.writeBuffer(uniformBuffer, 0, params);
          const encoder = device.createCommandEncoder();
          const pass = encoder.beginRenderPass({
            colorAttachments: [{
              view: context.getCurrentTexture().createView(),
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
              loadOp: offset === 0 ? "clear" : "load",
              storeOp: "store",
            }],
          });
          pass.setPipeline(pipeline);
          pass.setVertexBuffer(0, vertexBuffer);
          for (let i = 0; i < count; i++) {
            const entry = batch[i].entry;
            if (!entry || !entry.bindGroup) continue;
            activeKey = entry.key;
            pass.setBindGroup(0, entry.bindGroup, [i * UNIFORM_STRIDE]);
            pass.draw(6);
          }
          pass.end();
          device.queue.submit([encoder.finish()]);
        }
      } catch (_) { /* next frame or device.lost will recover */ }
    }

    function render(entry, rect, alpha) {
      if (!entry) { blank(); return; }
      renderLayers([{ entry, rect, alpha }]);
    }

    function show() {
      ui.lbCanvas.hidden = false;
      ui.lbCanvas.classList.add("is-visible");
    }
    function hide() {
      ui.lbCanvas.hidden = true;
      ui.lbCanvas.classList.remove("is-visible");
      blank();
    }

    return {
      init, isEnabled() { return enabled; }, maxTex() { return maxTex; },
      setLostHandler, setPinned, resize, get, put, blank, render, renderLayers, show, hide, clear,
      get cacheSize() { return cache.size; },
    };
  })();

  function lightboxItem() {
    return lb.itemId != null ? itemById(lb.itemId) : null;
  }

  function lightboxItems() {
    return state.items.filter((i) => i.meta && i.status !== "error");
  }

  function lightboxHasOutput(item) {
    return !!(item && item.status === "done" && item.result && (item.resultBlob || item.result.fileHandle));
  }

  function lightboxDims(item, src) {
    if (src === "out" && item.result && item.result.meta) {
      return {
        w: Math.max(1, item.result.meta.width_out || 1),
        h: Math.max(1, item.result.meta.height_out || 1),
      };
    }
    const m = item.meta || {};
    return { w: Math.max(1, m.width || 1), h: Math.max(1, m.height || 1) };
  }

  function lbReducedMotion() {
    return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  // ------------------------------------------------- lightbox base + tiles
  function tileSourceKey(item, src) {
    if (src === "out") {
      const r = item.result || {};
      const rm = r.meta || {};
      // Output files are fully identified by their bytes; include a per-result
      // nonce so two runs with identical output dimensions still differ.
      const rev = item.resultRev || r.rev || 0;
      return `out|${cacheFolderKey(item)}|${r.name || item.relPath || item.name || ""}|${r.sizeOut || 0}|${rm.width_out || 0}x${rm.height_out || 0}|${rev}`;
    }
    return `src|${cacheFolderKey(item)}|${item.relPath || item.name || ""}|${item.size || 0}|${itemMtime(item)}`;
  }

  function lightboxTileBandFormat(item, src) {
    if (!item) return "";
    if (src === "out") {
      const rm = item.result && item.result.meta;
      return String((rm && rm.format_out) || (item.meta && item.meta.format) || "");
    }
    return String((item.meta && item.meta.format) || "");
  }

  function lightboxUsesTileBands(item, src, tileMode) {
    if (!item || !tileMode) return false;
    const fmt = lightboxTileBandFormat(item, src);
    if (fmt === "tiff") return src === "orig";
    return fmt === "jpeg";
  }

  // Result generation counter: bump on every new processing outcome for an
  // item, so lightbox textures/keys derived from the old output can never be
  // reused after a re-run.
  let resultEpoch = 0;
  function bumpResultEpoch(item) {
    resultEpoch++;
    if (item) item.resultRev = resultEpoch;
  }

  function clearLightboxBaseImage() {
    if (lb.baseImage && typeof lb.baseImage.close === "function") {
      try { lb.baseImage.close(); } catch (_) { /* ignore */ }
    }
    lb.baseImage = null;
    lb.placeholderBlur = false;
  }

  function resetLightboxTiles() {
    lbTiles.writeEpoch = (lbTiles.writeEpoch || 0) + 1;
    const oldEpoch = lbTiles.epoch;
    if (oldEpoch > 0) {
      try { thumbPool.cancelByTag(`tiles|${oldEpoch}|`); } catch (_) { /* ignore */ }
    }
    lbTiles.epoch = oldEpoch + 1;
    if (lbTiles.prefetchTimer) { clearTimeout(lbTiles.prefetchTimer); lbTiles.prefetchTimer = 0; }
    lbTiles.lastScheduleSig = "";
    if (lbTiles.uploadRaf) { try { cancelAnimationFrame(lbTiles.uploadRaf); } catch (_) { /* ignore */ } lbTiles.uploadRaf = 0; }
    if (lbTiles.fadeRaf) { try { cancelAnimationFrame(lbTiles.fadeRaf); } catch (_) { /* ignore */ } lbTiles.fadeRaf = 0; }
    for (const rec of lbTiles.canvasBitmaps.values()) {
      try { rec.bitmap.close(); } catch (_) { /* ignore */ }
    }
    lbTiles.canvasBitmaps.clear();
    lbTiles.canvasBytes = 0;
    for (const task of lbTiles.uploadQueue) {
      if (task && task.bitmap) { try { task.bitmap.close(); } catch (_) { /* ignore */ } }
    }
    lbTiles.uploadQueue.length = 0;
    lbTiles.sourceKey = "";
    lbTiles.meta = null;
    lbTiles.building = false;
    lbTiles.failed = false;
    lbTiles.metaLoading = false;
    lbTiles.visibleLoading = false;
    if (ui.lbTileLoading) ui.lbTileLoading.hidden = true;
    lbTiles.pending.clear();
    // Keep transient upload failures (uploadRetries) separate from missing.
    // missing holds only permanent absences; upload retries aren't in missing.
    lbTiles.missing.clear();
    lbTiles.uploadRetries.clear();
    lbTiles.memTiles.clear();
    lbTiles.arrived.clear();
    lbTiles.tiffBands = false;
    lbTiles.bandNeedsSessionMeta = false;
    lbTiles.bandQueue.length = 0;
    lbTiles.bandQueuedTiles.clear();
    lbTiles.bandFailedTiles.clear();
    lbTiles.bandNeededTiles.clear();
    if (lbTiles.bandNeededTimer) { clearTimeout(lbTiles.bandNeededTimer); lbTiles.bandNeededTimer = 0; }
    lbTiles.bandComplete = false;
    lbTiles.bandRunning = false;
    lbTiles.bandOpened = false;
    lbTiles.bandOpenedKey = "";
    lbTiles.bandOpenedEpoch = 0;
    lbTiles.bandOpening = null;
    lbTiles.bandOpeningKey = "";
    lbTiles.bandOpeningEpoch = 0;
    if (lbTiles.warmTimer) { clearTimeout(lbTiles.warmTimer); lbTiles.warmTimer = 0; }
    try { tileWorker.close(); } catch (_) { /* ignore */ }
  }

  // clearThumbCache() calls resetLightboxTiles() even while the lightbox is
  // open. Restore the tile source state for the current image so HD tiles are
  // rescheduled and rebuilt instead of vanishing until the image is reopened.
  function rescheduleLightboxAfterCacheClear() {
    if (!lb.open) return;
    const item = lightboxItem();
    if (!item || !lb.tileMode || lb.baseFull) return;
    const src = lb.src === "out" ? "out" : "orig";
    const sourceKey = tileSourceKey(item, src);
    lbTiles.sourceKey = sourceKey;
    lbTiles.meta = null;
    lbTiles.failed = false;
    lbTiles.metaLoading = false;
    lbTiles.building = false;
    lbTiles.visibleLoading = false;
    const bandFmt = lightboxTileBandFormat(item, src);
    lbTiles.tiffBands = lightboxUsesTileBands(item, src, true);
    lbTiles.bandNeedsSessionMeta = !!(lbTiles.tiffBands && bandFmt === "jpeg");
    if (lbTiles.bandNeedsSessionMeta) {
      const openEpoch = lbTiles.epoch;
      ensureTiffTileOpen(openEpoch, sourceKey).catch(() => {
        if (openEpoch !== lbTiles.epoch) return;
        lbTiles.failed = true;
        updateLightboxTileLoadingUI();
      });
    }
    scheduleLightboxTileUpdate(0);
  }

  function setLightboxBaseLoading(loading) {
    lb.baseLoading = !!loading;
    if (ui.lbSpinner) ui.lbSpinner.hidden = !lb.baseLoading;
    if (lb.baseLoading) {
      lbTiles.visibleLoading = false;
      if (ui.lbTileLoading) ui.lbTileLoading.hidden = true;
    } else {
      updateLightboxTileLoadingUI();
    }
  }

  function lightboxTileLayerStrengthAt(scale, panX, panY, gOpt) {
    if (!lb.tileMode || lb.baseFull) return 0;
    if (!lb.naturalW || !lb.naturalH) return 0;
    const bw = lb.baseW || 0;
    const bh = lb.baseH || 0;
    if (!bw || !bh) return 0;
    const s = scale || 1;
    const g = gOpt || lbViewGeometry();
    const screenW = lb.naturalW * s;
    const screenH = lb.naturalH * s;
    // Base is already pixel-sharp at this display size: hide the tile layer.
    if (screenW <= bw * 1.02 && screenH <= bh * 1.02) return 0;
    // Fit view and below always show the base only (Micasa parity): keep the
    // tile cache warm but hide the HD layer.
    if (lb.fitScale > 0 && s <= lb.fitScale * 1.02) return 0;
    // Whole image (or most of it) is visible; tiles add no detail benefit.
    const visW = Math.min(1, g.vw / Math.max(1, screenW));
    const visH = Math.min(1, g.vh / Math.max(1, screenH));
    if (visW > 0.75 && visH > 0.75) return 0;
    const ratio = Math.max(screenW / Math.max(1, bw), screenH / Math.max(1, bh));
    const t = Math.max(0, Math.min(1, (ratio - 1.02) / 0.13));
    return t * t * (3 - 2 * t);
  }

  function lightboxTileLayerStrength() {
    if (!lb.tileMode || lb.baseFull) return 0;
    return lightboxTileLayerStrengthAt(lb.scale || 1, lb.x || 0, lb.y || 0);
  }

  function lightboxVisibleTilesCovered() {
    const meta = lbTiles.meta;
    if (!meta || !meta.cols || !meta.rows) return true;
    const g = lbViewGeometry();
    const range = lightboxTileGridRange(meta, lb.scale || 1, lb.x || 0, lb.y || 0, g);
    if (!range) return true;
    for (let ty = range.y0; ty <= range.y1; ty++) {
      for (let tx = range.x0; tx <= range.x1; tx++) {
        const key = `${lbTiles.sourceKey}|${tx}_${ty}`;
        // A tile rectangle that failed is skipped forever; it must not keep
        // the "loading tiles" spinner running permanently.
        if (lbTiles.bandFailedTiles.has(key)) continue;
        if (lbTiles.missing.has(key)) continue;
        if (!lightboxTileInMemory(tx, ty)) return false;
      }
    }
    return true;
  }

  function lightboxTileLoadingActive() {
    if (!lb.open || !lb.tileMode || lb.baseFull || !lbTiles.sourceKey) return false;
    if (lightboxTileLayerStrength() <= 0.001) return false;
    if (!lbTiles.meta) {
      if (lbTiles.failed) return false;
      if (lbTiles.tiffBands && lbTiles.bandNeedsSessionMeta && !lbTiles.bandComplete) return true;
      return !!(lbTiles.metaLoading || lbTiles.building || (lbTiles.tiffBands && lbTiles.bandOpened === false && lbTiles.bandOpening));
    }
    if (lbTiles.building) return true;
    return !lightboxVisibleTilesCovered();
  }

  function updateLightboxTileLoadingUI() {
    if (!ui.lbTileLoading) return;
    const active = !lb.baseLoading && lightboxTileLoadingActive();
    if (lbTiles.visibleLoading === active) return;
    lbTiles.visibleLoading = active;
    ui.lbTileLoading.hidden = !active;
  }

  function lightboxBaseBox(dims) {
    const scale = Math.min(1, BASE_MAX_SIDE / Math.max(1, dims.w, dims.h));
    return {
      w: Math.max(1, Math.round(dims.w * scale)),
      h: Math.max(1, Math.round(dims.h * scale)),
    };
  }

  function lbTileMemKey(tx, ty) {
    return `${lbTiles.sourceKey}|${tx}_${ty}`;
  }

  function lightboxTileGpuKey(memKey) {
    return `tile|${memKey}`;
  }

  function getLightbox2dContext() {
    if (lbTiles.canvasCtx) return lbTiles.canvasCtx;
    // #lbCanvas is permanently locked to WebGPU once initialized. The 2D
    // tile renderer therefore owns a dedicated canvas from the start.
    const canvas = ui.lb2dCanvas;
    if (!canvas) return null;
    try {
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      lbTiles.canvasCtx = ctx;
      return ctx;
    } catch (_) {
      return null;
    }
  }

  function lightboxTileFade(memKey) {
    const start = lbTiles.arrived.get(memKey);
    if (start == null || lbReducedMotion()) return 1;
    const k = (nowMs() - start) / TILE_FADE_MS;
    return k >= 1 ? 1 : Math.max(0, k);
  }

  function scheduleLightboxTileFade() {
    if (!lb.open) return;
    if (lbReducedMotion()) { drawLightbox(); return; }
    if (lbTiles.fadeRaf) return;
    const step = () => {
      lbTiles.fadeRaf = 0;
      if (!lb.open) return;
      const now = nowMs();
      let active = false;
      for (const [key, start] of [...lbTiles.arrived]) {
        if (now - start >= TILE_FADE_MS + 20) lbTiles.arrived.delete(key);
        else active = true;
      }
      drawLightbox();
      if (active) lbTiles.fadeRaf = requestAnimationFrame(step);
    };
    lbTiles.fadeRaf = requestAnimationFrame(step);
  }

  function lightboxTileGridRange(meta, scale, panX, panY, g) {
    const s = scale || 1;
    const imgW = lb.naturalW * s;
    const imgH = lb.naturalH * s;
    if (!(imgW > 0) || !(imgH > 0)) return null;
    const left = g.vw / 2 + (panX || 0) - imgW / 2;
    const top = g.vh / 2 + (panY || 0) - imgH / 2;
    const u0 = Math.max(0, Math.min(1, (0 - left) / imgW));
    const u1 = Math.max(0, Math.min(1, (g.vw - left) / imgW));
    const v0 = Math.max(0, Math.min(1, (0 - top) / imgH));
    const v1 = Math.max(0, Math.min(1, (g.vh - top) / imgH));
    if (!(u1 > u0) || !(v1 > v0)) return null;
    const cols = meta.cols;
    const rows = meta.rows;
    const tileSize = Math.max(1, Number(meta.tile) || TILE_SIZE);
    const decW = Math.max(1, Number(meta.dec_w) || 1);
    const decH = Math.max(1, Number(meta.dec_h) || 1);
    // Tile fractions come from the decoded pixel size (the last row/column can
    // be partial), not from cols/rows.
    const x0 = Math.max(0, Math.min(cols - 1, Math.floor((u0 * decW) / tileSize)));
    const x1 = Math.max(0, Math.min(cols - 1, Math.floor(Math.max(0, u1 * decW - 0.001) / tileSize)));
    const y0 = Math.max(0, Math.min(rows - 1, Math.floor((v0 * decH) / tileSize)));
    const y1 = Math.max(0, Math.min(rows - 1, Math.floor(Math.max(0, v1 * decH - 0.001) / tileSize)));
    if (x1 < x0 || y1 < y0) return null;
    return { x0, x1, y0, y1, imgW, imgH, left, top };
  }

  function lightboxTileNdcRect(meta, tx, ty, g) {
    const px = tx * meta.tile;
    const py = ty * meta.tile;
    const u0 = px / meta.dec_w;
    const v0 = py / meta.dec_h;
    const u1 = Math.min(meta.dec_w, px + meta.tile) / meta.dec_w;
    const v1 = Math.min(meta.dec_h, py + meta.tile) / meta.dec_h;
    const lx = g.ndc[0] + (g.ndc[2] - g.ndc[0]) * u0;
    const rx = g.ndc[0] + (g.ndc[2] - g.ndc[0]) * u1;
    const tyN = g.ndc[1] + (g.ndc[3] - g.ndc[1]) * v0;
    const byN = g.ndc[1] + (g.ndc[3] - g.ndc[1]) * v1;
    return [lx, tyN, rx, byN];
  }

  function lightboxTileCanvasRect(meta, tx, ty, imgW, imgH, left, top) {
    const px = tx * meta.tile;
    const py = ty * meta.tile;
    const u0 = px / meta.dec_w;
    const v0 = py / meta.dec_h;
    const u1 = Math.min(meta.dec_w, px + meta.tile) / meta.dec_w;
    const v1 = Math.min(meta.dec_h, py + meta.tile) / meta.dec_h;
    return {
      x: left + u0 * imgW,
      y: top + v0 * imgH,
      w: (u1 - u0) * imgW,
      h: (v1 - v0) * imgH,
    };
  }

  function computeLightboxTilePlan() {
    const meta = lbTiles.meta;
    if (!meta || !meta.cols || !meta.rows || !meta.dec_w || !meta.dec_h) return null;
    const g = lbViewGeometry();
    const animating = !!lb.raf
      || Math.abs((lb.tscale || 1) - (lb.scale || 1)) > 1e-3
      || Math.abs((lb.tx || 0) - (lb.x || 0)) > 1
      || Math.abs((lb.ty || 0) - (lb.y || 0)) > 1;
    const scale = animating ? (lb.tscale || lb.scale || 1) : (lb.scale || 1);
    const panX = animating ? (lb.tx || 0) : (lb.x || 0);
    const panY = animating ? (lb.ty || 0) : (lb.y || 0);
    const needsTiles = lightboxTileLayerStrengthAt(scale, panX, panY, g) > 0.001;
    const range = lightboxTileGridRange(meta, scale, panX, panY, g);
    if (!range) return { needsTiles, candidates: [], range: null };
    // Exactly one surrounding ring: viewport tiles ± 1, clipped to the image.
    // No velocity lookahead extra ring; panning re-runs this plan and only the
    // newly exposed ring tiles are fetched on demand.
    const lx0 = Math.max(0, range.x0 - 1);
    const ly0 = Math.max(0, range.y0 - 1);
    const lx1 = Math.min(meta.cols - 1, range.x1 + 1);
    const ly1 = Math.min(meta.rows - 1, range.y1 + 1);
    const imgW = lb.naturalW * scale;
    const imgH = lb.naturalH * scale;
    const uc = Math.max(0, Math.min(1, 0.5 - panX / Math.max(1, imgW)));
    const vc = Math.max(0, Math.min(1, 0.5 - panY / Math.max(1, imgH)));
    const cx = uc * meta.cols - 0.5;
    const cy = vc * meta.rows - 0.5;
    const visible = [];
    const ring = [];
    for (let ty = ly0; ty <= ly1; ty++) {
      for (let tx = lx0; tx <= lx1; tx++) {
        const isVisible = tx >= range.x0 && tx <= range.x1 && ty >= range.y0 && ty <= range.y1;
        const item = { x: tx, y: ty, d: (tx - cx) * (tx - cx) + (ty - cy) * (ty - cy) };
        if (isVisible) visible.push(item);
        else ring.push(item);
      }
    }
    visible.sort((a, b) => a.d - b.d);
    ring.sort((a, b) => a.d - b.d);
    return { needsTiles, candidates: visible.concat(ring), range };
  }

  function drawLightboxCanvasTiles() {
    const ctx = getLightbox2dContext();
    if (!ctx) return false;
    if (!lb.naturalW || !lb.naturalH) return true;
    const g = lbViewGeometry();
    const dpr = Math.max(1, Math.min(2, Number(window.devicePixelRatio) || 1));
    const cw = Math.max(1, Math.round(g.vw * dpr));
    const ch = Math.max(1, Math.round(g.vh * dpr));
    const canvas = ui.lb2dCanvas;
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, g.vw, g.vh);
    const s = lb.scale || 1;
    const imgW = lb.naturalW * s;
    const imgH = lb.naturalH * s;
    const left = g.vw / 2 + lb.x - imgW / 2;
    const top = g.vh / 2 + lb.y - imgH / 2;
    const alpha = lb.alpha;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    if (lb.baseImage) {
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
      if (lb.placeholderBlur) {
        const blurPx = Math.max(7, Math.min(24, imgW / 90));
        const padX = imgW * 0.025;
        const padY = imgH * 0.025;
        ctx.filter = `blur(${blurPx}px)`;
        ctx.drawImage(lb.baseImage, left - padX, top - padY, imgW + padX * 2, imgH + padY * 2);
      } else {
        ctx.drawImage(lb.baseImage, left, top, imgW, imgH);
      }
      ctx.restore();
    }
    const strength = lightboxTileLayerStrength();
    const meta = strength > 0.001 ? lbTiles.meta : null;
    if (meta && meta.cols && meta.rows && meta.dec_w && meta.dec_h) {
      const range = lightboxTileGridRange(meta, s, lb.x, lb.y, g);
      if (range) {
        for (let ty = range.y0; ty <= range.y1; ty++) {
          for (let tx = range.x0; tx <= range.x1; tx++) {
            const memKey = lbTileMemKey(tx, ty);
            const rec = lbTiles.canvasBitmaps.get(memKey);
            if (!rec) continue;
            rec.lastUsed = nowMs();
            const r = lightboxTileCanvasRect(meta, tx, ty, imgW, imgH, left, top);
            ctx.globalAlpha = Math.max(0, Math.min(1, alpha * strength * lightboxTileFade(memKey)));
            ctx.drawImage(rec.bitmap, r.x, r.y, r.w, r.h);
          }
        }
      }
    }
    ctx.globalAlpha = 1;
    canvas.hidden = false;
    canvas.classList.add("is-visible");
    return true;
  }

  function lightboxTileInMemory(tx, ty) {
    const memKey = lbTileMemKey(tx, ty);
    if (gpuLb.isEnabled() && !lb.forceImg) return !!gpuLb.get(lightboxTileGpuKey(memKey));
    return lbTiles.canvasBitmaps.has(memKey);
  }

  function trimCanvasTileMemory() {
    // Never evict tiles currently visible in the viewport; they would be
    // re-read immediately and cause visible flicker under tight budgets.
    const visible = new Set();
    try {
      const meta = lbTiles.meta;
      if (meta && meta.cols && meta.rows) {
        const g = lbViewGeometry();
        const range = lightboxTileGridRange(meta, lb.scale || 1, lb.x || 0, lb.y || 0, g);
        if (range) {
          for (let ty = range.y0; ty <= range.y1; ty++) {
            for (let tx = range.x0; tx <= range.x1; tx++) visible.add(`${lbTiles.sourceKey}|${tx}_${ty}`);
          }
        }
      }
    } catch (_) { /* ignore */ }
    while (lbTiles.canvasBytes > CANVAS_TILE_BUDGET && lbTiles.canvasBitmaps.size > 1) {
      let oldestKey = null;
      let oldest = null;
      for (const [key, rec] of lbTiles.canvasBitmaps) {
        if (visible.has(key)) continue;
        if (!oldest || rec.lastUsed < oldest.lastUsed) { oldest = rec; oldestKey = key; }
      }
      if (!oldestKey) {
        // Visible tiles alone exceed the budget: evict the least-recently-used
        // visible tile so decoded bitmap memory stays bounded.
        for (const [key, rec] of lbTiles.canvasBitmaps) {
          if (!oldest || rec.lastUsed < oldest.lastUsed) { oldest = rec; oldestKey = key; }
        }
      }
      if (!oldestKey) break;
      lbTiles.canvasBytes = Math.max(0, lbTiles.canvasBytes - oldest.bytes);
      lbTiles.canvasBitmaps.delete(oldestKey);
      try { oldest.bitmap.close(); } catch (_) { /* ignore */ }
    }
  }

  function commitLightboxTile(task) {
    if (task.epoch !== lbTiles.epoch || !lb.tileMode || lb.baseFull) return false;
    const bmp = task.bitmap;
    if (!bmp) return false;
    const memKey = lbTileMemKey(task.tx, task.ty);
    if (gpuLb.isEnabled() && !lb.forceImg) {
      const entry = gpuLb.put(lightboxTileGpuKey(memKey), bmp, bmp.width, bmp.height);
      if (!entry) return false;
      lbTiles.arrived.set(memKey, nowMs());
      recordBench("tile-upload", nowMs() - task.t0, { ok: true, tiles: 1 });
      drawLightbox();
      scheduleLightboxTileFade();
      updateLightboxTileLoadingUI();
      return true;
    }
    if (!getLightbox2dContext()) return false;
    const old = lbTiles.canvasBitmaps.get(memKey);
    if (old) {
      lbTiles.canvasBytes = Math.max(0, lbTiles.canvasBytes - old.bytes);
      try { old.bitmap.close(); } catch (_) { /* ignore */ }
    }
    const bytes = Math.max(0, bmp.width * bmp.height * 4);
    lbTiles.canvasBitmaps.set(memKey, { bitmap: bmp, bytes, lastUsed: nowMs() });
    lbTiles.canvasBytes += bytes;
    task.bitmap = null;
    trimCanvasTileMemory();
    lbTiles.arrived.set(memKey, nowMs());
    recordBench("tile-decode", nowMs() - task.t0, { ok: true, tiles: 1 });
    drawLightbox();
    scheduleLightboxTileFade();
    updateLightboxTileLoadingUI();
    return true;
  }

  function drainLightboxTileUploads() {
    if (lbTiles.uploadRaf) return;
    const run = () => {
      lbTiles.uploadRaf = 0;
      let done = 0;
      while (lbTiles.uploadQueue.length && done < 2) {
        const task = lbTiles.uploadQueue.shift();
        done++;
        try {
          if (task.epoch === lbTiles.epoch) {
            const ok = commitLightboxTile(task);
            if (!ok) {
              // Upload/commit failed transiently: retry a limited number of
              // times instead of permanently blacklisting the tile.
              const tries = (lbTiles.uploadRetries.get(task.key) || 0) + 1;
              if (tries >= 4) lbTiles.missing.add(task.key);
              else lbTiles.uploadRetries.set(task.key, tries);
            }
          }
        } finally {
          lbTiles.pending.delete(task.key);
          if (task.bitmap) { try { task.bitmap.close(); } catch (_) { /* ignore */ } }
        }
      }
      if (lbTiles.uploadQueue.length) lbTiles.uploadRaf = requestAnimationFrame(run);
      else scheduleLightboxTileUpdate(0);
      updateLightboxTileLoadingUI();
    };
    lbTiles.uploadRaf = requestAnimationFrame(run);
  }

  function startLightboxTileLoad(tx, ty, epoch, sourceKey) {
    const key = `${sourceKey}|${tx}_${ty}`;
    lbTiles.pending.add(key);
    updateLightboxTileLoadingUI();
    const t0 = nowMs();
    (async () => {
      let bmp = null;
      let queued = false;
      let retryScheduled = false;
      try {
        let rec = lbTiles.memTiles.get(key) || null;
        let readFailed = false;
        if (!rec) {
          const got = await tileGetTileRecChecked(sourceKey, tx, ty);
          if (epoch !== lbTiles.epoch) return;
          readFailed = !got.ok;
          rec = got.value;
        }
        if (!rec || !rec.blob) {
          if (lbTiles.tiffBands) {
            if (!lbTiles.bandFailedTiles.has(key)) {
              lbTiles.bandNeededTiles.set(key, { x: tx, y: ty, epoch, sourceKey });
              if (!lbTiles.bandNeededTimer) {
                lbTiles.bandNeededTimer = setTimeout(() => {
                  lbTiles.bandNeededTimer = 0;
                  flushNeededTileRects(epoch, sourceKey);
                }, 60);
              }
            }
            return;
          }
          if (readFailed) {
            // Storage error, not a confirmed cache miss: retry a few times
            // instead of permanently blacklisting the tile.
            const tries = (lbTiles.uploadRetries.get(key) || 0) + 1;
            if (tries >= 4) lbTiles.missing.add(key);
            else {
              lbTiles.uploadRetries.set(key, tries);
              scheduleLightboxTileUpdate(120 * tries, true);
              retryScheduled = true;
            }
            return;
          }
          // Cache meta exists but this tile record is gone (evicted/partial):
          // drop meta so ensureTileBuild can rebuild the bundle.
          const metaKey = tileCachePrefix(sourceKey) + "meta";
          idbBatchDelete(["tiles", "tileIndex"], [metaKey]).catch(() => {});
          lbTiles.meta = null;
          lbTiles.failed = false;
          lbTiles.missing.clear();
          lbTiles.uploadRetries.clear();
          scheduleLightboxTileUpdate(0);
          return;
        }
        try {
          bmp = await createImageBitmap(rec.blob);
        } catch (_decodeErr) {
          // Corrupt cached blob: drop it and invalidate the bundle/meta so a
          // rebuild can regenerate this tile instead of marking it missing.
          const badKey = tileCachePrefix(sourceKey) + `t|${tx}_${ty}`;
          idbBatchDelete(["tiles", "tileIndex"], [badKey]).catch(() => {});
          lbTiles.memTiles.delete(key);
          if (epoch === lbTiles.epoch) {
            lbTiles.failed = false;
            lbTiles.missing.delete(key);
            lbTiles.uploadRetries.delete(key);
            if (lbTiles.tiffBands) {
              lbTiles.bandQueuedTiles.delete(key);
              lbTiles.bandFailedTiles.delete(key);
              lbTiles.bandComplete = false;
              requestTileRect(tx, ty, tx, ty, epoch, sourceKey);
            } else {
              const metaKey = tileCachePrefix(sourceKey) + "meta";
              idbBatchDelete(["tiles", "tileIndex"], [metaKey]).catch(() => {});
              lbTiles.meta = null;
              lbTiles.missing.clear();
              lbTiles.uploadRetries.clear();
              scheduleLightboxTileUpdate(0);
            }
          }
          return;
        }
        if (epoch !== lbTiles.epoch) return;
        lbTiles.uploadQueue.push({
          epoch, tx, ty, key, bitmap: bmp, t0,
        });
        queued = true;
        bmp = null;
        drainLightboxTileUploads();
      } catch (err) {
        if (epoch === lbTiles.epoch) lbTiles.missing.add(key);
        recordBench("tile-load-error", nowMs() - t0, { ok: false });
      } finally {
        if (bmp) { try { bmp.close(); } catch (_) { /* ignore */ } }
        if (!queued) {
          lbTiles.pending.delete(key);
          if (lbTiles.bandNeededTiles.size && lbTiles.pending.size === 0) {
            if (lbTiles.bandNeededTimer) { clearTimeout(lbTiles.bandNeededTimer); lbTiles.bandNeededTimer = 0; }
            flushNeededTileRects(epoch, sourceKey);
          }
          if (!retryScheduled) scheduleLightboxTileUpdate(20, true);
          updateLightboxTileLoadingUI();
        }
      }
    })();
  }

  function lightboxNeedsTiles() {
    const scale = lb.tscale || lb.scale || 1;
    return lightboxTileLayerStrengthAt(scale, lb.tx || 0, lb.ty || 0) > 0.001;
  }

  function updateLightboxTiles() {
    if (!lb.open || !lb.tileMode || lb.baseFull || !lbTiles.sourceKey) {
      updateLightboxTileLoadingUI();
      return;
    }
    if (!lbTiles.meta) {
      if (lbTiles.metaLoading) { updateLightboxTileLoadingUI(); return; }
      if (lbTiles.tiffBands) {
        if (lbTiles.bandNeedsSessionMeta) {
          if (!lbTiles.bandComplete && !lbTiles.failed && lightboxNeedsTiles()) {
            const openEpoch = lbTiles.epoch;
            ensureTiffTileOpen(openEpoch, lbTiles.sourceKey).catch(() => {
              if (openEpoch !== lbTiles.epoch) return;
              lbTiles.failed = true;
              updateLightboxTileLoadingUI();
            });
          }
          updateLightboxTileLoadingUI();
          return;
        }
        seedTiffTileMeta();
      } else {
        if (lightboxNeedsTiles() && !lbTiles.building && !lbTiles.failed) {
          const item = lightboxItem();
          if (item) ensureTileBuild(item, "orig", lb.loadToken, lbTiles.sourceKey);
        }
        updateLightboxTileLoadingUI();
        return;
      }
    }
    const plan = computeLightboxTilePlan();
    if (!plan || !plan.needsTiles) {
      updateLightboxTileLoadingUI();
      return;
    }
    const epoch = lbTiles.epoch;
    const sourceKey = lbTiles.sourceKey;
    // Drop queued-but-not-started rectangles that no longer intersect the
    // current viewport+ring (the user kept panning past them).
    if (lbTiles.bandQueue.length) {
      const wanted = new Set(plan.candidates.map((c) => `${sourceKey}|${c.x}_${c.y}`));
      for (let i = lbTiles.bandQueue.length - 1; i >= 0; i--) {
        const q = lbTiles.bandQueue[i];
        if (!q || q.epoch !== epoch || q.sourceKey !== sourceKey) continue;
        if (q.keys.some((k) => wanted.has(k))) continue;
        for (const k of q.keys) lbTiles.bandQueuedTiles.delete(k);
        lbTiles.bandQueue.splice(i, 1);
      }
    }
    for (const c of plan.candidates) {
      if (lbTiles.pending.size >= 16) break;
      const key = `${sourceKey}|${c.x}_${c.y}`;
      if (lbTiles.tiffBands && (lbTiles.bandQueuedTiles.has(key) || lbTiles.bandFailedTiles.has(key) || lbTiles.bandNeededTiles.has(key))) continue;
      if (lbTiles.pending.has(key) || lbTiles.missing.has(key)) continue;
      if (lightboxTileInMemory(c.x, c.y)) continue;
      startLightboxTileLoad(c.x, c.y, epoch, sourceKey);
    }
    updateLightboxTileLoadingUI();
  }

  function scheduleLightboxTileUpdate(delay = 35, force = false) {
    if (!lb.open || !lb.tileMode || lb.baseFull) return;
    // drawLightbox() calls this on every animation frame / pointermove.
    // Skip identical view signatures so we do not rebuild and sort the tile
    // candidate list dozens of times per second without any view change.
    // Explicit retry/state-change callers pass force=true because failures
    // change pending/retry state without changing the view signature.
    if (delay > 0 && !force) {
      const sig = [
        lbTiles.epoch, lbTiles.sourceKey, lbTiles.meta && lbTiles.meta.tile,
        lbTiles.meta && lbTiles.meta.cols, lbTiles.meta && lbTiles.meta.rows,
        Math.round((lb.scale || 0) * 1000), Math.round(lb.x || 0), Math.round(lb.y || 0),
        Math.round(lb.vpW || 0), Math.round(lb.vpH || 0),
      ].join("|");
      if (sig === lbTiles.lastScheduleSig) return;
      lbTiles.lastScheduleSig = sig;
    }
    // While the pointer is actively dragging, debounce tile scheduling so a
    // fast pan does not queue full-resolution decodes for rings the user has
    // already dragged past. pointerup schedules an immediate update, and a
    // paused mid-drag still loads the current ring after the debounce.
    const dragging = !!(lb.drag && lb.drag.moved);
    const effDelay = (delay > 0 && !force && dragging) ? Math.max(delay, 140) : delay;
    if (lbTiles.prefetchTimer) {
      if (effDelay > 0) {
        if (!dragging) return;
        clearTimeout(lbTiles.prefetchTimer);
        lbTiles.prefetchTimer = 0;
      } else {
        clearTimeout(lbTiles.prefetchTimer);
        lbTiles.prefetchTimer = 0;
        updateLightboxTiles();
        return;
      }
    }
    lbTiles.prefetchTimer = setTimeout(() => {
      lbTiles.prefetchTimer = 0;
      updateLightboxTiles();
    }, Math.max(0, effDelay));
  }

  function ensureTileBuild(item, src, token, sourceKey) {
    if (!item || lbTiles.building || lbTiles.meta) return;
    const epoch = lbTiles.epoch;
    const tag = `tiles|${epoch}|${sourceKey}`;
    const t0 = nowMs();
    lbTiles.building = true;
    updateLightboxTileLoadingUI();
    const job = tileBuildChain.catch(() => null).then(async () => {
      if (epoch !== lbTiles.epoch || !lb.open || sourceKey !== lbTiles.sourceKey) return null;
      const file = await lightboxSourceFile(item, src);
      if (!file) throw new Error(t("无法解码此图片"));
      if (epoch !== lbTiles.epoch) return null;
      const reply = await thumbPool.requestTiles(
        file,
        { tileSize: TILE_SIZE, quality: TILE_QUALITY },
        item.meta,
        tag
      );
      if (!reply || !reply.meta || !reply.meta.ok) {
        throw new Error((reply && reply.meta && reply.meta.error) || t("无法生成瓦片"));
      }
      const stored = await tilePutBundle(sourceKey, reply.meta, reply.payload);
      return { meta: reply.meta, stored, payload: reply.payload };
    });
    tileBuildChain = job.catch(() => null);
    job.then((result) => {
      if (epoch !== lbTiles.epoch) return;
      lbTiles.building = false;
      const meta = result && result.meta;
      if (meta && !(result && result.stored)) {
        // Storage failed (quota/unavailable): keep the built tiles in memory
        // for this session so the lightbox can still render HD detail.
        cacheBundleInMemory(sourceKey, meta, result.payload);
        lbTiles.meta = meta;
        lbTiles.failed = false;
        lbTiles.missing.clear();
        lbTiles.storageDegraded = true;
        scheduleLightboxTileUpdate(0);
        updateLightboxTileLoadingUI();
        return;
      }
      if (meta) {
        lbTiles.meta = meta;
        lbTiles.failed = false;
        lbTiles.missing.clear();
        recordBench("tile-build", nowMs() - t0, {
          ok: true,
          tiles: Array.isArray(meta.tiles) ? meta.tiles.length : 0,
        });
        scheduleLightboxTileUpdate(0);
      }
      updateLightboxTileLoadingUI();
    }).catch((err) => {
      if (epoch !== lbTiles.epoch) return;
      lbTiles.building = false;
      if (err && err.name === "AbortError") { updateLightboxTileLoadingUI(); return; }
      lbTiles.failed = true;
      recordBench("tile-build", nowMs() - t0, { ok: false });
      updateLightboxTileLoadingUI();
    });
  }

  function seedTiffTileMeta() {
    if (lbTiles.meta) return;
    const w = Math.max(1, lb.naturalW || 1);
    const h = Math.max(1, lb.naturalH || 1);
    lbTiles.meta = {
      ok: true,
      format: "tiles",
      tile: TILE_SIZE,
      src_w: w,
      src_h: h,
      dec_w: w,
      dec_h: h,
      cols: Math.max(1, Math.ceil(w / TILE_SIZE)),
      rows: Math.max(1, Math.ceil(h / TILE_SIZE)),
      alpha: false,
      codec: "jpeg",
      mime: "image/jpeg",
      tiles: [],
      partial: true,
    };
  }

  function lightboxViewportTileCenter() {
    const meta = lbTiles.meta;
    if (!meta) return { x: 0, y: 0 };
    const g = lbViewGeometry();
    const s = lb.tscale || lb.scale || 1;
    const range = lightboxTileGridRange(meta, s, lb.tx || 0, lb.ty || 0, g);
    if (!range) return { x: 0, y: 0 };
    return { x: (range.x0 + range.x1) / 2, y: (range.y0 + range.y1) / 2 };
  }

  function prioritizeTileBandQueue() {
    if (lbTiles.bandQueue.length < 2) return;
    const c = lightboxViewportTileCenter();
    lbTiles.bandQueue.sort((a, b) => {
      const adx = (a.tx0 + a.tx1) / 2 - c.x;
      const ady = (a.ty0 + a.ty1) / 2 - c.y;
      const bdx = (b.tx0 + b.tx1) / 2 - c.x;
      const bdy = (b.ty0 + b.ty1) / 2 - c.y;
      return (adx * adx + ady * ady) - (bdx * bdx + bdy * bdy);
    });
  }

  // Delete `tiles` (array of {x,y}) from `remaining` and group them into a
  // small set of axis-aligned tile rectangles: viewport+ring loads in one
  // request, an L-shaped pan delta in at most two.
  function tileRectsFromTiles(tiles) {
    const remaining = new Set(tiles.map((t) => `${t.x}_${t.y}`));
    const sorted = tiles.slice().sort((a, b) => a.y - b.y || a.x - b.x);
    const rects = [];
    for (const t of sorted) {
      if (!remaining.has(`${t.x}_${t.y}`)) continue;
      let x1 = t.x;
      while (remaining.has(`${x1 + 1}_${t.y}`)) x1++;
      let y1 = t.y;
      outer: while (true) {
        const ny = y1 + 1;
        for (let x = t.x; x <= x1; x++) {
          if (!remaining.has(`${x}_${ny}`)) break outer;
        }
        y1 = ny;
      }
      for (let y = t.y; y <= y1; y++) {
        for (let x = t.x; x <= x1; x++) remaining.delete(`${x}_${y}`);
      }
      rects.push({ tx0: t.x, ty0: t.y, tx1: x1, ty1: y1 });
    }
    return rects;
  }

  function flushNeededTileRects(epoch, sourceKey) {
    if (epoch !== lbTiles.epoch || sourceKey !== lbTiles.sourceKey) {
      lbTiles.bandNeededTiles.clear();
      return;
    }
    if (!lbTiles.bandNeededTiles.size) return;
    const pendingTiles = [];
    for (const [key, t] of lbTiles.bandNeededTiles) {
      if (t.epoch !== epoch || t.sourceKey !== sourceKey) continue;
      if (lbTiles.bandQueuedTiles.has(key) || lbTiles.bandFailedTiles.has(key)) continue;
      pendingTiles.push({ x: t.x, y: t.y });
    }
    lbTiles.bandNeededTiles.clear();
    if (!pendingTiles.length) return;
    const rects = tileRectsFromTiles(pendingTiles);
    for (const r of rects) {
      requestTileRect(r.tx0, r.ty0, r.tx1, r.ty1, epoch, sourceKey);
    }
  }

  function ensureTiffTileOpen(epoch, sourceKey) {
    if (lbTiles.bandOpened && lbTiles.bandOpenedKey === sourceKey && lbTiles.bandOpenedEpoch === epoch) {
      return Promise.resolve();
    }
    if (lbTiles.bandOpening && lbTiles.bandOpeningKey === sourceKey && lbTiles.bandOpeningEpoch === epoch) {
      return lbTiles.bandOpening;
    }
    const p = (async () => {
      const item = lightboxItem();
      if (!item) throw new Error(t("无法解码此图片"));
      const src = lb.src === "out" ? "out" : "orig";
      const file = await lightboxSourceFile(item, src);
      if (!file) throw new Error(t("无法解码此图片"));
      if (epoch !== lbTiles.epoch) {
        const err = new Error(t("操作已中断"));
        err.name = "AbortError";
        throw err;
      }
      const reply = await tileWorker.open(file, { tileSize: TILE_SIZE, quality: TILE_QUALITY }, sourceKey);
      if (epoch !== lbTiles.epoch) return;
      const sm = reply && reply.meta;
      if (sm && sm.ok && sm.format === "tiles" && sm.cols && sm.rows && sm.dec_w && sm.dec_h) {
        if (!lbTiles.meta) {
          lbTiles.meta = {
            ok: true, format: "tiles", tile: sm.tile, src_w: sm.src_w, src_h: sm.src_h,
            dec_w: sm.dec_w, dec_h: sm.dec_h, cols: sm.cols, rows: sm.rows,
            alpha: !!sm.alpha, codec: sm.codec, mime: sm.mime, tiles: [], partial: true,
          };
        } else {
          lbTiles.meta.cols = sm.cols;
          lbTiles.meta.rows = sm.rows;
          lbTiles.meta.dec_w = sm.dec_w;
          lbTiles.meta.dec_h = sm.dec_h;
          lbTiles.meta.tile = sm.tile;
          lbTiles.meta.codec = sm.codec;
          lbTiles.meta.alpha = !!sm.alpha;
          lbTiles.meta.mime = sm.mime;
        }
      }
      lbTiles.bandOpened = true;
      lbTiles.bandOpenedKey = sourceKey;
      lbTiles.bandOpenedEpoch = epoch;
      scheduleLightboxTileUpdate(0);
    })();
    lbTiles.bandOpening = p;
    lbTiles.bandOpeningKey = sourceKey;
    lbTiles.bandOpeningEpoch = epoch;
    p.catch(() => {}).finally(() => {
      if (lbTiles.bandOpening === p) lbTiles.bandOpening = null;
    });
    return p;
  }

  function warmTiffTileSession(token, epoch, sourceKey) {
    if (!lbTiles.tiffBands || lbTiles.warmTimer) return;
    lbTiles.warmTimer = setTimeout(() => {
      lbTiles.warmTimer = 0;
      if (!lb.open || token !== lb.loadToken || epoch !== lbTiles.epoch) return;
      if (!lbTiles.tiffBands) return;
      // Do not read the whole file into WASM while the user is only viewing
      // the fit-size base image. Opening is done on demand when tiles are
      // actually needed (zooming in / 100%).
      if (lightboxTileLayerStrength() <= 0.01) return;
      ensureTiffTileOpen(epoch, sourceKey).catch(() => { /* warmup is best-effort */ });
    }, lbTiles.bandNeedsSessionMeta ? 350 : 700);
  }

  function requestTileRect(tx0, ty0, tx1, ty1, epoch, sourceKey) {
    if (epoch !== lbTiles.epoch || lbTiles.bandComplete) return;
    const meta = lbTiles.meta;
    if (meta && meta.cols && meta.rows) {
      tx0 = Math.max(0, Math.min(meta.cols - 1, tx0));
      ty0 = Math.max(0, Math.min(meta.rows - 1, ty0));
      tx1 = Math.max(tx0, Math.min(meta.cols - 1, tx1));
      ty1 = Math.max(ty0, Math.min(meta.rows - 1, ty1));
    }
    const keys = [];
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const k = `${sourceKey}|${tx}_${ty}`;
        if (lbTiles.bandQueuedTiles.has(k) || lbTiles.bandFailedTiles.has(k)) continue;
        keys.push(k);
      }
    }
    if (!keys.length) return;
    for (const k of keys) lbTiles.bandQueuedTiles.add(k);
    lbTiles.bandQueue.push({ tx0, ty0, tx1, ty1, keys, epoch, sourceKey });
    prioritizeTileBandQueue();
    updateLightboxTileLoadingUI();
    pumpTileBands(epoch, sourceKey);
  }

  async function pumpTileBands(epoch, sourceKey) {
    if (lbTiles.bandRunning) return;
    if (epoch !== lbTiles.epoch) return;
    if (!lbTiles.bandQueue.length) return;
    lbTiles.bandRunning = true;
    try {
      while (lbTiles.bandQueue.length && epoch === lbTiles.epoch) {
        if (!(lbTiles.bandOpened && lbTiles.bandOpenedKey === sourceKey && lbTiles.bandOpenedEpoch === epoch)) {
          await ensureTiffTileOpen(epoch, sourceKey);
          if (epoch !== lbTiles.epoch) return;
        }
        prioritizeTileBandQueue();
        const req = lbTiles.bandQueue.shift();
        if (!req || req.epoch !== epoch || req.sourceKey !== sourceKey) continue;
        if (!req.keys.some((k) => lbTiles.bandQueuedTiles.has(k))) continue;
        try {
          const t0 = nowMs();
          const reply = await tileWorker.band(req.ty0, req.ty1 + 1, req.tx0, req.tx1 + 1);
          if (epoch !== lbTiles.epoch) return;
          const meta = reply && reply.meta;
          if (!meta || !meta.ok) throw new Error((meta && meta.error) || t("无法生成瓦片"));
          const storeMeta = { ...meta, partial: true, complete: false };
          const stored = await tilePutBundle(sourceKey, storeMeta, reply.payload);
          if (epoch !== lbTiles.epoch) return;
          if (!stored) {
            // Persistent cache write failed; keep this band in memory so the
            // viewer still shows HD tiles and does not re-decode the band.
            cacheBundleInMemory(sourceKey, storeMeta, reply.payload);
            lbTiles.storageDegraded = true;
          }
          if (lbTiles.meta) {
            lbTiles.meta.cols = meta.cols;
            lbTiles.meta.rows = meta.rows;
            lbTiles.meta.dec_w = meta.dec_w;
            lbTiles.meta.dec_h = meta.dec_h;
            lbTiles.meta.tile = meta.tile;
            lbTiles.meta.codec = meta.codec;
            lbTiles.meta.alpha = !!meta.alpha;
            lbTiles.meta.mime = meta.mime;
          } else {
            lbTiles.meta = meta;
          }
          for (const k of req.keys) lbTiles.bandQueuedTiles.delete(k);
          const bandTiles = Array.isArray(meta.tiles) ? meta.tiles.length : 0;
          if (meta.range_full_bundle || bandTiles >= Math.max(1, (meta.cols || 0) * (meta.rows || 0))) {
            // Orientation/layout fallback returned the complete bundle.
            lbTiles.bandComplete = true;
            for (const q of lbTiles.bandQueue) {
              for (const k of q.keys) lbTiles.bandQueuedTiles.delete(k);
            }
            lbTiles.bandQueue.length = 0;
          }
          recordBench("tile-band", nowMs() - t0, {
            ok: true,
            tiles: bandTiles,
          });
          scheduleLightboxTileUpdate(0);
        } catch (err) {
          if (epoch !== lbTiles.epoch) return;
          for (const k of req.keys) {
            lbTiles.bandQueuedTiles.delete(k);
            lbTiles.bandFailedTiles.add(k);
          }
          // A WASM trap inside the band request resets tileSession in the
          // worker; force the next requested band to open a fresh session.
          lbTiles.bandOpened = false;
          lbTiles.bandOpenedKey = "";
          lbTiles.bandOpenedEpoch = 0;
          recordBench("tile-band", 0, { ok: false });
        }
        updateLightboxTileLoadingUI();
      }
    } catch (err) {
      if (epoch === lbTiles.epoch) {
        for (const q of lbTiles.bandQueue) {
          for (const k of q.keys) {
            lbTiles.bandQueuedTiles.delete(k);
            lbTiles.bandFailedTiles.add(k);
          }
        }
        lbTiles.bandQueue.length = 0;
        recordBench("tile-band-open", 0, { ok: false });
        updateLightboxTileLoadingUI();
      }
    } finally {
      if (epoch === lbTiles.epoch) {
        lbTiles.bandRunning = false;
        if (lbTiles.bandQueue.length) pumpTileBands(epoch, sourceKey);
        else if (lbTiles.bandNeededTiles.size && lbTiles.pending.size === 0) {
          flushNeededTileRects(epoch, sourceKey);
        }
        updateLightboxTileLoadingUI();
      }
    }
  }

  function loadLightboxTileMeta(sourceKey, token, epoch) {
    if (!lb.tileMode || lb.baseFull || !sourceKey) return;
    lbTiles.metaLoading = true;
    updateLightboxTileLoadingUI();
    tileGetMeta(sourceKey).then((meta) => {
      if (token !== lb.loadToken || epoch !== lbTiles.epoch) return;
      lbTiles.metaLoading = false;
      if (meta && meta.cols && meta.rows && meta.dec_w && meta.dec_h) {
        lbTiles.meta = meta;
        lbTiles.failed = false;
        scheduleLightboxTileUpdate(0);
      } else if (lightboxNeedsTiles()) {
        scheduleLightboxTileUpdate(0);
      }
      updateLightboxTileLoadingUI();
    }).catch(() => {
      if (token !== lb.loadToken || epoch !== lbTiles.epoch) return;
      lbTiles.metaLoading = false;
      if (lightboxNeedsTiles()) scheduleLightboxTileUpdate(0);
      updateLightboxTileLoadingUI();
    });
  }

  async function makeBlurredBitmap(bitmap, radius) {
    try {
      if (!bitmap || typeof OffscreenCanvas === "undefined") return null;
      const w = bitmap.width || 0;
      const h = bitmap.height || 0;
      if (!w || !h) return null;
      const canvas = new OffscreenCanvas(w, h);
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.filter = `blur(${Math.max(3, Math.min(24, Number(radius) || 8))}px)`;
      const ox = Math.max(1, Math.round(w * 0.05));
      const oy = Math.max(1, Math.round(h * 0.05));
      ctx.drawImage(bitmap, -ox, -oy, w + ox * 2, h + oy * 2);
      if (typeof createImageBitmap === "function") return await createImageBitmap(canvas);
    } catch (_) { /* fall back to the unblurred bitmap */ }
    return null;
  }

  async function loadLightboxBaseGpu(item, src, token, dims) {
    const sourceKey = tileSourceKey(item, src);
    lbTiles.sourceKey = sourceKey;
    const epoch = lbTiles.epoch;
    const box = lightboxBaseBox(dims);
    lb.baseBox = box;
    lb.baseW = box.w;
    lb.baseH = box.h;
    const baseKey = gpuKey(item, src, "base");
    const previewKey = gpuKey(item, src, "preview");
    const thumbKey = gpuKey(item, src, "thumb");

    const existingBase = gpuLb.get(baseKey);
    if (existingBase) {
      gpuUseTexture(existingBase, baseKey);
      loadLightboxTileMeta(sourceKey, token, epoch);
      warmTiffTileSession(token, epoch, sourceKey);
      scheduleLightboxTileUpdate(0);
      return true;
    }
    const previewEntry = gpuLb.get(previewKey);
    const thumbEntry = gpuLb.get(thumbKey);
    if (item.thumbUrl) {
      try {
        const blob = await fetch(item.thumbUrl).then((r) => r.blob());
        if (token !== lb.loadToken) return true;
        const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
        if (token !== lb.loadToken) { try { bmp.close(); } catch (_) { /* ignore */ } return true; }
        const radius = Math.max(4, Math.min(18, Math.min(bmp.width || 1, bmp.height || 1) / 18));
        const blurred = await makeBlurredBitmap(bmp, radius);
        if (token !== lb.loadToken) {
          try { bmp.close(); } catch (_) { /* ignore */ }
          if (blurred) { try { blurred.close(); } catch (_) { /* ignore */ } }
          return true;
        }
        if (blurred) {
          try { bmp.close(); } catch (_) { /* ignore */ }
          lb.placeholderBlur = true;
          gpuSetStage(blurred, thumbKey + "|blur", false);
        } else {
          gpuSetStage(bmp, thumbKey, false);
        }
      } catch (_) { /* thumbnail is only a first approximation */ }
    }
    if (!lb.gpuTexture) {
      if (previewEntry) gpuUseTexture(previewEntry, previewKey);
      else if (thumbEntry) gpuUseTexture(thumbEntry, thumbKey);
    }

    let blob = null;
    const memPreview = memGetBasePreview(basePreviewKey(sourceKey, box.w, box.h));
    if (memPreview && memPreview.blob) blob = memPreview.blob;
    if (token !== lb.loadToken) return true;
    if (!blob) {
      try {
        const canon = await ensureCanonicalPreview(item, src, dims);
        if (token !== lb.loadToken) return true;
        blob = canon.blob;
      } catch (err) {
        if (lb.placeholderBlur) return false;
        return !!lb.gpuTexture;
      }
    }
    if (!blob) {
      if (lb.gpuTexture) setLightboxBaseLoading(false);
      return !!lb.gpuTexture;
    }
    let bm = null;
    try {
      bm = await createImageBitmap(blob);
    } catch (_) {
      if (lb.placeholderBlur) return false;
      return !!lb.gpuTexture;
    }
    if (token !== lb.loadToken) { try { bm.close(); } catch (_) { /* ignore */ } return true; }
    const hadPreview = !!lb.gpuTexture;
    const baseEntry = gpuLb.put(baseKey, bm, bm.width, bm.height);
    const bw = bm.width;
    const bh = bm.height;
    try { bm.close(); } catch (_) { /* ignore */ }
    if (!baseEntry) {
      if (lb.placeholderBlur) return false;
      return !!lb.gpuTexture;
    }
    lb.baseW = bw;
    lb.baseH = bh;
    gpuUseTexture(baseEntry, baseKey);
    if (hadPreview) {
      lb.alpha = Math.max(0.35, Math.min(1, lb.alpha || 0.35));
      lb.talpha = 1;
      lbStartAnim(190);
    }
    loadLightboxTileMeta(sourceKey, token, epoch);
    scheduleLightboxTileUpdate(0);
    warmTiffTileSession(token, epoch, sourceKey);
    return true;
  }

  async function loadLightboxBaseCanvas(item, src, token, dims) {
    const ctx = getLightbox2dContext();
    if (!ctx) return false;
    const sourceKey = tileSourceKey(item, src);
    lbTiles.sourceKey = sourceKey;
    const epoch = lbTiles.epoch;
    const box = lightboxBaseBox(dims);
    lb.baseBox = box;
    lb.baseW = box.w;
    lb.baseH = box.h;
    const file = await lightboxSourceFile(item, src);
    if (token !== lb.loadToken) return true;
    if (!file) {
      showLightboxPlaceholder(t("无法解码此图片"));
      return true;
    }
    let blob = null;
    const memPreview = memGetBasePreview(basePreviewKey(sourceKey, box.w, box.h));
    if (memPreview && memPreview.blob) blob = memPreview.blob;
    if (token !== lb.loadToken) return true;
    if (!blob) {
      // Show the grid thumbnail immediately as a soft blurred placeholder
      // underneath the blocking "显影中" spinner; keep the spinner until the
      // real base preview arrives.
      if (item.thumbUrl) {
        try {
          const thumbBlob = await fetch(item.thumbUrl).then((r) => r.blob());
          if (token !== lb.loadToken) return true;
          const thumbBmp = await createImageBitmap(thumbBlob);
          if (token !== lb.loadToken) { try { thumbBmp.close(); } catch (_) { /* ignore */ } return true; }
          if (!lb.baseImage) {
            clearLightboxBaseImage();
            lb.baseImage = thumbBmp;
            lb.placeholderBlur = true;
            lb.hasImage = true;
            lb.alpha = lb.talpha = 1;
            ui.lbCanvas.hidden = false;
            ui.lbCanvas.classList.add("is-visible");
            ui.lbImg.hidden = true;
            layoutLightbox(true);
          } else {
            try { thumbBmp.close(); } catch (_) { /* ignore */ }
          }
        } catch (_) { /* blurred placeholder is best-effort */ }
      }
      try {
        const canon = await ensureCanonicalPreview(item, src, dims);
        if (token !== lb.loadToken) return true;
        blob = canon.blob;
      } catch (err) {
        return false;
      }
    }
    let bm = null;
    try {
      bm = await createImageBitmap(blob);
    } catch (_) {
      return false;
    }
    if (token !== lb.loadToken) { try { bm.close(); } catch (_) { /* ignore */ } return true; }
    const hadPlaceholder = lb.placeholderBlur;
    clearLightboxBaseImage();
    lb.baseImage = bm;
    lb.placeholderBlur = false;
    lb.baseW = bm.width || box.w;
    lb.baseH = bm.height || box.h;
    ui.lbCanvas.hidden = false;
    ui.lbCanvas.classList.add("is-visible");
    ui.lbImg.hidden = true;
    setLightboxBaseLoading(false);
    ui.lbPlaceholder.hidden = true;
    lb.hasImage = true;
    lb.alpha = lb.talpha = 1;
    if (hadPlaceholder) drawLightbox();
    else layoutLightbox(true);
    loadLightboxTileMeta(sourceKey, token, epoch);
    scheduleLightboxTileUpdate(0);
    warmTiffTileSession(token, epoch, sourceKey);
    return true;
  }

  function lbHasImage() {
    if (!lb.open || !lb.hasImage) return false;
    if (lb.tileMode && !lb.baseFull) {
      return !!(lb.gpuTexture || lb.baseImage || !ui.lbImg.hidden);
    }
    return gpuLb.isEnabled() && !lb.forceImg ? !!lb.gpuTexture : !ui.lbImg.hidden;
  }

  // Shared geometry for CSS fallback and the WebGPU quad: image centre in
  // viewport space, expressed both in CSS pixels and clip coordinates.
  function lbViewGeometry() {
    if (!lb.vpW || lb.geoDirty) {
      const r = ui.lbViewport.getBoundingClientRect();
      lb.vpLeft = r.left;
      lb.vpTop = r.top;
      lb.vpW = Math.max(1, r.width);
      lb.vpH = Math.max(1, r.height);
      lb.geoDirty = false;
    }
    const rect = { left: lb.vpLeft, top: lb.vpTop, width: lb.vpW, height: lb.vpH };
    const vw = lb.vpW;
    const vh = lb.vpH;
    const s = lb.scale || 1;
    const w = lb.naturalW * s;
    const h = lb.naturalH * s;
    const cx = vw / 2 + lb.x;
    const cy = vh / 2 + lb.y;
    return {
      rect, vw, vh,
      ndc: [
        (cx - w / 2) / vw * 2 - 1,
        1 - (cy - h / 2) / vh * 2,
        (cx + w / 2) / vw * 2 - 1,
        1 - (cy + h / 2) / vh * 2,
      ],
    };
  }

  function drawLightbox() {
    if (!lb.open) return;
    if (gpuLb.isEnabled() && !lb.forceImg) {
      if (ui.lb2dCanvas) { ui.lb2dCanvas.hidden = true; ui.lb2dCanvas.classList.remove("is-visible"); }
      const g = lbViewGeometry();
      gpuLb.resize(g.vw, g.vh, window.devicePixelRatio || 1);
      if (lb.tileMode && !lb.baseFull) {
        const layers = [];
        if (lb.gpuTexture) layers.push({ entry: lb.gpuTexture, rect: g.ndc, alpha: lb.alpha });
        const strength = lightboxTileLayerStrength();
        const meta = strength > 0.001 ? lbTiles.meta : null;
        if (meta && meta.cols && meta.rows && meta.dec_w && meta.dec_h) {
          const range = lightboxTileGridRange(meta, lb.scale || 1, lb.x, lb.y, g);
          if (range) {
            for (let ty = range.y0; ty <= range.y1; ty++) {
              for (let tx = range.x0; tx <= range.x1; tx++) {
                const memKey = lbTileMemKey(tx, ty);
                const entry = gpuLb.get(lightboxTileGpuKey(memKey));
                if (!entry) continue;
                layers.push({
                  entry,
                  rect: lightboxTileNdcRect(meta, tx, ty, g),
                  alpha: lb.alpha * strength * lightboxTileFade(memKey),
                });
              }
            }
          }
        }
        gpuLb.renderLayers(layers);
        scheduleLightboxTileUpdate();
        return;
      }
      gpuLb.render(lb.gpuTexture, g.ndc, lb.alpha);
      return;
    }
    if (lb.tileMode && !lb.baseFull && drawLightboxCanvasTiles()) {
      scheduleLightboxTileUpdate();
      return;
    }
    if (ui.lb2dCanvas) { ui.lb2dCanvas.hidden = true; ui.lb2dCanvas.classList.remove("is-visible"); }
    const img = ui.lbImg;
    img.style.width = `${lb.naturalW}px`;
    img.style.height = `${lb.naturalH}px`;
    img.style.transform = `translate(calc(-50% + ${lb.x}px), calc(-50% + ${lb.y}px)) scale(${lb.scale || 1})`;
    img.style.opacity = String(lb.alpha);
    // Labels intentionally track the target, not each interpolated frame.
  }

  function lbUpdateLabels(scale, mode) {
    const pct = Math.round((scale || 1) * 100);
    ui.lbZoomLabel.textContent = mode === "fit" ? t("适应") : `${pct}%`;
    ui.lbZoomFit.classList.toggle("active", mode === "fit");
    ui.lbZoom100.classList.toggle("active", mode !== "fit" && Math.abs((scale || 1) - 1) < 0.005);
    ui.lbViewport.classList.toggle("is-zoomed", mode !== "fit" || (scale || 1) > (lb.fitScale || 1) * 1.02);
  }

  function applyLightboxTransform() { drawLightbox(); }

  function lbTick(ts) {
    lb.raf = 0;
    if (!lb.open) return;
    if (!lb.lastTs) lb.lastTs = ts;
    const dt = Math.min(48, Math.max(1, ts - lb.lastTs));
    lb.lastTs = ts;
    const k = 1 - Math.exp(-dt / Math.max(24, lb.tau || 90));
    const ds = lb.tscale - lb.scale;
    const dx = lb.tx - lb.x;
    const dy = lb.ty - lb.y;
    const da = lb.talpha - lb.alpha;
    if (Math.abs(ds) < 1e-4 && Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05 && Math.abs(da) < 0.002) {
      lb.scale = lb.tscale; lb.x = lb.tx; lb.y = lb.ty; lb.alpha = lb.talpha;
      drawLightbox();
      return;
    }
    lb.scale += ds * k;
    lb.x += dx * k;
    lb.y += dy * k;
    lb.alpha += da * k;
    drawLightbox();
    lb.raf = requestAnimationFrame(lbTick);
  }

  function lbStartAnim(tau) {
    if (tau) lb.tau = tau;
    if (lbReducedMotion()) {
      lb.scale = lb.tscale; lb.x = lb.tx; lb.y = lb.ty; lb.alpha = lb.talpha;
      drawLightbox();
      return;
    }
    if (!lb.raf) { lb.lastTs = 0; lb.raf = requestAnimationFrame(lbTick); }
  }

  function lbStopAnim() {
    if (lb.raf) { try { cancelAnimationFrame(lb.raf); } catch (_) { /* ignore */ } }
    lb.raf = 0;
  }

  function lbReveal(dir) {
    lb.zoomMode = "fit";
    lb.tscale = lb.fitScale;
    lb.tx = 0; lb.ty = 0; lb.talpha = 1;
    lb.scale = lb.tscale;
    if (dir && !lbReducedMotion()) {
      lb.x = -dir * Math.min(46, (ui.lbViewport.clientWidth || 800) * 0.055);
      lb.y = 0;
      lb.alpha = 0.3;
      lbStartAnim(210);
    } else {
      lb.x = 0; lb.y = 0; lb.alpha = 1;
      drawLightbox();
    }
    lbUpdateLabels(lb.tscale, lb.zoomMode);
  }

  function layoutLightbox(resetView) {
    if (!lb.open) return;
    lb.geoDirty = true;
    const g = lbViewGeometry();
    const vw = g.vw;
    const vh = g.vh;
    if (!lb.naturalW || !lb.naturalH) return;
    lb.fitScale = Math.min((vw * 0.94) / lb.naturalW, (vh * 0.94) / lb.naturalH, 1);
    if (!(lb.fitScale > 0)) lb.fitScale = 1;
    if (resetView) {
      lb.zoomMode = "fit";
      lb.x = lb.tx = 0;
      lb.y = lb.ty = 0;
    }
    if (lb.zoomMode === "fit") {
      lb.tscale = lb.fitScale;
      lb.x = lb.tx = 0;
      lb.y = lb.ty = 0;
    } else if (!(lb.tscale > 0)) {
      lb.tscale = lb.scale || lb.fitScale;
    }
    if (gpuLb.isEnabled()) {
      // On window resize / orientation change (resetView=false) only the fit
      // scale needs refreshing; a user zooming at 100% must not be thrown back
      // to "fit" by lbReveal(). A fresh load (resetView=true) still reveals.
      if (resetView) {
        if (lb.gpuTexture) lbReveal(lb.loadDir || 0);
      } else if (lb.gpuTexture && lb.alpha > 0) {
        drawLightbox();
      }
    } else {
      lb.scale = lb.tscale;
      if (resetView && !lbReducedMotion()) {
        lb.alpha = 0.35;
        lb.talpha = 1;
        lbStartAnim(200);
      } else {
        lb.alpha = lb.talpha = 1;
      }
      applyLightboxTransform();
    }
    lbUpdateLabels(lb.tscale, lb.zoomMode);
  }

  // Zoom around (cx, cy) in viewport-centre coordinates. Target values are
  // animated, so wheel ticks from a high-rate mouse accumulate smoothly.
  function setLightboxScale(next, cx = 0, cy = 0, mode = "free", tau) {
    const prev = lb.tscale || lb.scale || 1;
    const clamped = Math.min(LB_MAX_SCALE, Math.max(LB_MIN_SCALE, next));
    if (!Number.isFinite(clamped) || clamped <= 0) return;
    const k = clamped / prev;
    lb.tx = cx - (cx - lb.tx) * k;
    lb.ty = cy - (cy - lb.ty) * k;
    lb.tscale = clamped;
    lb.zoomMode = mode;
    // Any explicit zoom by the user wins over late async texture upgrades.
    lb.viewLocked = true;
    // Labels follow the target immediately; the image itself eases there.
    lbUpdateLabels(clamped, mode);
    lbStartAnim(tau || (mode === "free" ? 85 : 200));
  }

  function zoomLightboxBy(factor, clientX, clientY) {
    if (!lb.open) return;
    const g = lbViewGeometry();
    const cx = clientX != null ? clientX - (g.rect.left + g.rect.width / 2) : 0;
    const cy = clientY != null ? clientY - (g.rect.top + g.rect.height / 2) : 0;
    setLightboxScale((lb.tscale || lb.scale || 1) * factor, cx, cy, "free");
  }

  function lightboxFit() {
    if (!lb.open) return;
    const g = lbViewGeometry();
    lb.fitScale = Math.min((g.vw * 0.94) / lb.naturalW,
      (g.vh * 0.94) / lb.naturalH, 1) || 1;
    setLightboxScale(lb.fitScale, 0, 0, "fit", 210);
    lb.tx = 0;
    lb.ty = 0;
  }

  function lightboxActual() {
    if (!lb.open) return;
    setLightboxScale(1, 0, 0, "free", 210);
    lb.tx = 0;
    lb.ty = 0;
    const tiled = lb.tileMode && !lb.baseFull;
    if (tiled) {
      // Large images render 100% from the tile ring over the base texture;
      // never reload them through the full-resolution <img> fallback.
      scheduleLightboxTileUpdate(0);
      return;
    }
    // A preview texture (or no texture yet) zoomed to 100% is not the
    // original. Do not require lb.gpuTexture here: switching images can put
    // us in the window before the first texture arrives, and that used to
    // leave a blurry preview at 100% once it finally showed up.
    if (gpuLb.isEnabled() && !lb.forceImg && !/\|full$/.test(lb.gpuKey || "")) {
      const item = lightboxItem();
      const isTiff = !!(item && item.meta && item.meta.format === "tiff");
      toast(isTiff
        ? t("当前不是全分辨率纹理，100% 使用高分辨率预览")
        : t("当前不是全分辨率纹理，100% 改用原图显示"), "info", 2600);
      lb.forceImg = true;
      lb.afterLoadActual = true;
      loadLightboxImage();
    }
  }

  function showLightboxPlaceholder(text) {
    ui.lbImg.hidden = true;
    try { gpuLb.hide(); } catch (_) { /* ignore */ }
    clearLightboxBaseImage();
    ui.lbCanvas.hidden = true;
    ui.lbCanvas.classList.remove("is-visible");
    lb.gpuTexture = null;
    try { gpuLb.setPinned(null); } catch (_) { /* ignore */ }
    lb.hasImage = false;
    lb.alpha = lb.talpha = 0;
    lbStopAnim();
    lbUpdateLabels(lb.tscale || 1, lb.zoomMode || "fit");
    setLightboxBaseLoading(false);
    lbTiles.visibleLoading = false;
    if (ui.lbTileLoading) ui.lbTileLoading.hidden = true;
    ui.lbPlaceholder.hidden = false;
    ui.lbPlaceholder.textContent = text;
  }

  function updateLightboxSelectBtn() {
    if (!ui.lbSelectBtn) return;
    const item = lightboxItem();
    if (!item) {
      ui.lbSelectBtn.disabled = true;
      return;
    }
    const on = !!item.selected;
    ui.lbSelectBtn.textContent = on ? t("取消勾选") : t("勾选此图");
    ui.lbSelectBtn.setAttribute("aria-pressed", on ? "true" : "false");
    ui.lbSelectBtn.disabled = isBusy() || !item.selectable;
  }

  function refreshLightboxMeta() {
    if (!lb.open) return;
    const item = lightboxItem();
    if (!item) { closeLightbox(); return; }

    const list = lightboxItems();
    const idx = list.findIndex((i) => i.id === item.id);
    ui.lbNo.textContent = `${String(idx + 1).padStart(2, "0")} / ${String(list.length).padStart(2, "0")}`;
    ui.lbName.textContent = item.name;

    const meta = item.meta;
    const metaParts = [`${meta.width} × ${meta.height}`, fmtLabel(meta.format), formatBytes(item.size)];
    if (meta.orientation && meta.orientation !== 1) metaParts.push(t("EXIF 方向 {n}", { n: meta.orientation }));
    ui.lbMeta.textContent = metaParts.join(" · ");

    const hasOut = lightboxHasOutput(item);
    if (!hasOut && lb.src === "out") {
      lb.src = "orig";
      lb.zoomMode = "fit";
      lb.x = 0;
      lb.y = 0;
      loadLightboxImage();
    }
    ui.lbCompare.hidden = !hasOut;
    for (const b of ui.lbCompare.querySelectorAll("button[data-lb-src]")) {
      const on = b.dataset.lbSrc === lb.src;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    }

    // Caption: dims / format / size flow + output info when available.
    const pred = computeDims(meta.width, meta.height, settings);
    const outFmt = resolveOutFormat(meta.format, settings.format);
    const flow = `${meta.width}×${meta.height} → ${pred.w}×${pred.h} · ${fmtLabel(meta.format)} → ${fmtLabel(outFmt)}`;
    if (item.status === "done" && item.result) {
      const r = item.result;
      const eng = r.meta.engine === "native" ? t("原生引擎") : "WASM Lanczos3";
      const dir = r.dirRel && r.dirRel.length ? r.dirRel.join("/") + "/" : "";
      ui.lbCaption.textContent = `${flow} · ${t("输出")} ${dir}${r.name} · ${r.meta.width_out}×${r.meta.height_out} · ${formatBytes(r.sizeOut)} · ${eng}${r.meta.fallback ? t("（回退）") : ""}`;
    } else if (item.status === "failed") {
      ui.lbCaption.textContent = `${flow} · ${t("失败：{err}", { err: item.error || t("未知错误") })}`;
    } else if (item.status === "working") {
      ui.lbCaption.textContent = `${flow} · ${t("正在处理…")}`;
    } else {
      ui.lbCaption.textContent = `${flow} · ${t("原图")} ${formatBytes(item.size)}`;
    }

    updateLightboxSelectBtn();
  }

  function gpuKey(item, src, stage) {
    // Output textures depend on the result generation; original textures only
    // depend on the source file. Include both so a re-run never reuses stale
    // output textures and reopening the same source still hits the cache.
    if (src === "out") return `${item.id}|out|${item.resultRev || 0}|${stage}`;
    return `${item.id}|orig|${stage}`;
  }

  function gpuPreviewBox(w, h) {
    const cap = Math.min(2048, gpuLb.maxTex());
    const scale = Math.min(1, cap / Math.max(1, w, h));
    return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
  }

  async function lightboxSourceFile(item, src) {
    try {
      if (src === "out") {
        if (item.resultBlob) return item.resultBlob;
        if (item.result && item.result.fileHandle) return await item.result.fileHandle.getFile();
        return null;
      }
      const file = item.file || (item.fileHandle ? await item.fileHandle.getFile() : null);
      if (file && item && !item.file) item.file = file;
      return file;
    } catch (_) { return null; }
  }

  function gpuUseTexture(entry, key) {
    // Only the first texture of a *new render batch* may establish fit/alpha.
    // A later preview->full upgrade must only swap pixels, otherwise an async
    // full decode would reset a 100% zoom the user just requested.
    const first = lb.presentedKey !== lb.renderKey;
    lb.presentedKey = lb.renderKey;
    lb.gpuTexture = entry;
    lb.gpuKey = key;
    try { gpuLb.setPinned(key); } catch (_) { /* ignore */ }
    lb.hasImage = true;
    const isBaseKey = /\|(base|full)$/.test(key || "");
    // Large tile-mode images keep the blocking "显影中" indicator until the
    // actual base/full texture arrives. A blurred thumbnail or preview may be
    // drawn underneath meanwhile, but it must not hide the loading state.
    if (!(lb.tileMode && !lb.baseFull) || isBaseKey) setLightboxBaseLoading(false);
    if (isBaseKey) lb.placeholderBlur = false;
    ui.lbPlaceholder.hidden = true;
    gpuLb.show();
    if (first) {
      lb.alpha = lb.talpha = 1;
      if (!lb.viewLocked) layoutLightbox(true);
      else drawLightbox();
      lb.loadDir = 0;
    } else {
      drawLightbox();
    }
  }

  function gpuSetStage(bitmap, key, crossFade) {
    if (!bitmap) return false;
    const entry = gpuLb.put(key, bitmap, bitmap.width, bitmap.height);
    try { bitmap.close(); } catch (_) { /* ignore */ }
    if (!entry) return false;
    gpuUseTexture(entry, key);
    if (crossFade) {
      lb.alpha = Math.max(0.35, Math.min(1, lb.alpha || 0.35));
      lb.talpha = 1;
      lbStartAnim(190);
    }
    return true;
  }

  // Warm the previous/next preview textures while the current image is shown.
  const gpuPrefetchPending = new Set();

  function gpuPrefetch(item, src) {
    if (!gpuLb.isEnabled()) return;
    const list = lightboxItems();
    const idx = list.findIndex((i) => i.id === item.id);
    if (idx < 0 || list.length < 2) return;
    const seen = new Set();
    for (const d of [1, -1]) {
      const neighbour = list[(idx + d + list.length) % list.length];
      if (!neighbour || neighbour.id === item.id || seen.has(neighbour.id)) continue;
      seen.add(neighbour.id);
      const key = gpuKey(neighbour, src, "preview");
      if (gpuLb.get(key) || gpuPrefetchPending.has(key)) continue;
      gpuPrefetchPending.add(key);
      const epoch = lb.sessionEpoch;
      const dims = lightboxDims(neighbour, src);
      const box = gpuPreviewBox(dims.w, dims.h);
      const tag = `prefetch|${epoch}`;
      lightboxSourceFile(neighbour, src).then((file) => {
        if (!file || !gpuLb.isEnabled() || lb.sessionEpoch !== epoch || !lb.open) return null;
        return thumbPool.requestDecode(file, box.w, box.h, src === "orig" ? neighbour.meta : null, tag);
      }).then((r) => {
        if (!r) return;
        try {
          // Drop the result if the user moved on / closed the lightbox while
          // the decode was in flight.
          if (lb.open && lb.sessionEpoch === epoch && gpuLb.isEnabled() && !gpuLb.get(key)) {
            gpuLb.put(key, r.bitmap, r.width, r.height);
          }
        } catch (_) { /* ignore */ } finally {
          try { r.bitmap.close(); } catch (_) { /* ignore */ }
        }
      }).catch(() => { /* prefetch is best-effort */ })
        .finally(() => { gpuPrefetchPending.delete(key); });
    }
  }

  // Progressive GPU load: cached texture -> cached thumbnail -> ~2048 preview
  // -> full resolution. Each step replaces the previous one with a short
  // cross-fade, so the viewport never sits empty waiting for a huge decode.
  async function gpuLoadImage(item, src, token, dims) {
    const fullKey = gpuKey(item, src, "full");
    const previewKey = gpuKey(item, src, "preview");
    const thumbKey = gpuKey(item, src, "thumb");

    // A cached full texture is final: show it and stop. A cached preview or
    // thumbnail is only a first frame — it must NOT short-circuit the full
    // decode, otherwise every image reached by arrow keys stays blurry at 100%.
    const fullEntry = gpuLb.get(fullKey);
    if (fullEntry) {
      gpuUseTexture(fullEntry, fullKey);
      gpuPrefetch(item, src);
      return true;
    }
    const previewEntry = gpuLb.get(previewKey);
    const thumbEntry = gpuLb.get(thumbKey);
    if (previewEntry) {
      gpuUseTexture(previewEntry, previewKey);
      gpuPrefetch(item, src);
    } else if (thumbEntry) {
      gpuUseTexture(thumbEntry, thumbKey);
    }

    if (!lb.gpuTexture && src === "orig" && item.thumbUrl) {
      try {
        const blob = await fetch(item.thumbUrl).then((r) => r.blob());
        const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
        if (token !== lb.loadToken) { bmp.close(); return false; }
        gpuSetStage(bmp, thumbKey, false);
      } catch (_) { /* thumbnail is only a first approximation */ }
    }

    const file = await lightboxSourceFile(item, src);
    if (token !== lb.loadToken) return false;
    if (!file) {
      // A thumbnail is not a successful decode; let the caller fall back to
      // the <img> renderer or show an error instead of silently stopping.
      if (previewEntry && lb.gpuTexture) { setLightboxBaseLoading(false); return true; }
      return false;
    }

    if (!previewEntry) {
      const box = gpuPreviewBox(dims.w, dims.h);
      try {
        const r = await thumbPool.requestDecode(file, box.w, box.h, src === "orig" ? item.meta : null, `main|${lb.sessionEpoch}`);
        if (token !== lb.loadToken) { try { r.bitmap.close(); } catch (_) {} return false; }
        gpuSetStage(r.bitmap, previewKey, !!lb.gpuTexture);
      } catch (_) {
        // Preview decode failed after a thumbnail was shown: fall back rather
        // than leaving the user stuck on a blurry thumbnail with no error.
        return false;
      }
      if (token !== lb.loadToken) return true;
    }
    gpuPrefetch(item, src);

    // Always attempt the full-resolution texture, even when a preview was
    // already cached by neighbour prefetching.
    if (dims.w <= gpuLb.maxTex() && dims.h <= gpuLb.maxTex()
      && dims.w * dims.h * 4 <= 256 * 1024 * 1024 && !gpuLb.get(fullKey)) {
      try {
        const r = await thumbPool.requestDecode(file, 0, 0, src === "orig" ? item.meta : null, `main|${lb.sessionEpoch}`);
        if (token !== lb.loadToken) { try { r.bitmap.close(); } catch (_) {} return true; }
        gpuSetStage(r.bitmap, fullKey, true);
      } catch (_) { /* preview stays usable */ }
    }
    return true;
  }

  async function loadLightboxImage() {
    const item = lightboxItem();
    const token = ++lb.loadToken;
    resetLightboxTiles();
    clearLightboxBaseImage();
    if (lb.url) { try { URL.revokeObjectURL(lb.url); } catch (_) { /* ignore */ } lb.url = null; }
    lbStopAnim();
    lb.gpuTexture = null;
    try { gpuLb.setPinned(null); } catch (_) { /* ignore */ }
    lb.hasImage = false;
    lb.alpha = lb.talpha = 0;
    try { gpuLb.hide(); } catch (_) { /* ignore */ }
    ui.lbCanvas.hidden = true;
    ui.lbCanvas.classList.remove("is-visible");
    if (ui.lb2dCanvas) { ui.lb2dCanvas.hidden = true; ui.lb2dCanvas.classList.remove("is-visible"); }
    ui.lbImg.hidden = true;
    ui.lbImg.onload = null;
    ui.lbImg.onerror = null;
    ui.lbImg.removeAttribute("src");
    ui.lbPlaceholder.hidden = true;
    lb.tileMode = false;
    lb.baseFull = true;
    lb.baseBox = null;
    setLightboxBaseLoading(!!item);
    if (!item) return;

    const src = lb.src === "out" ? "out" : "orig";
    const renderKey = `${item.id}|${src}`;
    // A genuinely new image/source unlocks the view; a reload of the same
    // image (e.g. the 100% fallback) must keep the user's zoom intent.
    if (lb.renderKey !== renderKey) {
      lb.renderKey = renderKey;
      lb.presentedKey = "";
      lb.viewLocked = false;
    }
    const dims = lightboxDims(item, src);
    lb.naturalW = dims.w;
    lb.naturalH = dims.h;
    // Normal / small images keep the legacy full-resolution path (and its
    // exact <img>/texture behaviour). Only large originals switch to the
    // base + 1024px tile-ring pipeline.
    const small = src !== "orig"
      || (dims.w * dims.h <= 8_000_000 && Math.max(dims.w, dims.h) <= 2560);
    lb.baseFull = small;
    lb.tileMode = !small;
    const bandFmt = lightboxTileBandFormat(item, src);
    lbTiles.tiffBands = lightboxUsesTileBands(item, src, lb.tileMode);
    lbTiles.bandNeedsSessionMeta = !!(lbTiles.tiffBands && bandFmt === "jpeg");
    lb.baseW = dims.w;
    lb.baseH = dims.h;

    if (gpuLb.isEnabled() && !lb.forceImg) {
      const ok = lb.tileMode
        ? await loadLightboxBaseGpu(item, src, token, dims)
        : await gpuLoadImage(item, src, token, dims);
      if (token !== lb.loadToken) return;
      if (ok) return;
      // GPU upload/decoding failed for this image: continue with the canvas
      // tile renderer or the <img> fallback so nothing is lost.
      try { gpuLb.hide(); } catch (_) { /* ignore */ }
      lb.gpuTexture = null;
      setLightboxBaseLoading(true);
    }

    if (lb.tileMode) {
      const ok = await loadLightboxBaseCanvas(item, src, token, dims);
      if (token !== lb.loadToken) return;
      if (ok) return;
      lb.tileMode = false;
      lb.hasImage = false;
      clearLightboxBaseImage();
      ui.lbCanvas.hidden = true;
      ui.lbCanvas.classList.remove("is-visible");
    }

    let url = null;
    let file = null;
    let origTiff = false;
    try {
      if (src === "out") {
        if (item.resultBlob) {
          url = URL.createObjectURL(item.resultBlob);
        } else if (item.result && item.result.fileHandle) {
          file = await item.result.fileHandle.getFile();
          if (token !== lb.loadToken) return;
          url = URL.createObjectURL(file);
        }
      } else {
        file = item.file || (item.fileHandle ? await item.fileHandle.getFile() : null);
        if (file) {
          item.file = file;
          if (item.meta && item.meta.format === "tiff") origTiff = true;
          else url = URL.createObjectURL(file);
        }
      }
    } catch (_) {
      url = null;
    }
    if (token !== lb.loadToken) {
      if (url) { try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ } }
      return;
    }
    if (origTiff) {
      if (!file) {
        showLightboxPlaceholder(t("无法解码此图片"));
        return;
      }
      try {
        // Browsers cannot render TIFF in <img>: generate a WASM-rendered
        // high-quality preview blob (capped at ~2048px) while keeping the
        // lightbox geometry at the original oriented dimensions.
        const cap = 2048;
        const scale = Math.min(1, cap / Math.max(1, dims.w, dims.h));
        const pw = Math.max(1, Math.round(dims.w * scale));
        const ph = Math.max(1, Math.round(dims.h * scale));
        const reply = await thumbPool.requestPreview(file, pw, ph, "png", [255, 255, 255], item.meta, `main|${lb.sessionEpoch}`);
        if (token !== lb.loadToken) return;
        if (!reply || !reply.blob) throw new Error(t("无法生成预览"));
        url = URL.createObjectURL(reply.blob);
      } catch (err) {
        if (token !== lb.loadToken) return;
        showLightboxPlaceholder(friendlyError(err) || t("无法解码此图片"));
        return;
      }
    }
    if (!url) {
      showLightboxPlaceholder(src === "out" ? t("输出结果暂不可预览") : t("无法解码此图片"));
      return;
    }

    lb.url = url;
    const img = ui.lbImg;
    img.onload = () => {
      if (token !== lb.loadToken) return;
      setLightboxBaseLoading(false);
      ui.lbPlaceholder.hidden = true;
      img.hidden = false;
      lb.hasImage = true;
      lb.alpha = lb.talpha = 1;
      lb.tscale = lb.fitScale;
      lb.tx = lb.ty = 0;
      if (lb.afterLoadActual) {
        lb.afterLoadActual = false;
        lightboxActual();
      } else {
        layoutLightbox(true);
      }
    };
    img.onerror = () => {
      if (token !== lb.loadToken) return;
      showLightboxPlaceholder(t("无法解码此图片"));
    };
    img.src = url;
  }

  function showLightboxItem(item, dir = 0) {
    lb.itemId = item.id;
    lb.sessionEpoch = (lb.sessionEpoch || 0) + 1;
    thumbPool.cancelByTag("prefetch|");
    thumbPool.cancelByTag("main|");
    // Lightbox base previews share the canonical cache with the inspector;
    // cancel only the cheap inspector re-render, never its canonical decode.
    try { thumbPool.cancelByTag("inspector|"); } catch (_) { /* ignore */ }
    // A new lightbox session / navigation always starts a fresh render batch,
    // even when it is the same item id. Otherwise a cached texture would be
    // presented with the alpha left at 0 by loadLightboxImage() (black screen).
    lb.renderKey = "";
    lb.presentedKey = "";
    lb.viewLocked = false;
    lb.zoomMode = "fit";
    lb.x = lb.tx = 0;
    lb.y = lb.ty = 0;
    lb.loadDir = dir;
    lb.forceImg = false;
    lb.afterLoadActual = false;
    lb.drag = null;
    lb.touch = null;
    lb.pinch = null;
    if (state.activeId !== item.id) setActiveItem(item.id, { preview: false });
    refreshLightboxMeta();
    loadLightboxImage();
  }

  function openLightbox(id) {
    const item = itemById(id);
    if (!item || !item.meta || item.status === "error") return;
    if (!lb.open) {
      lb.prevFocus = document.activeElement;
      lb.open = true;
      lb.geoDirty = true;
      ui.lightbox.hidden = false;
      document.body.classList.add("lb-open");
      const pageEl = document.querySelector(".page");
      if (pageEl) pageEl.inert = true;
    }
    lb.src = "orig";
    showLightboxItem(item);
    try { ui.lbClose.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
  }

  function closeLightbox() {
    if (!lb.open) return;
    lb.open = false;
    lb.itemId = null;
    lb.sessionEpoch = (lb.sessionEpoch || 0) + 1;
    thumbPool.cancelByTag("prefetch|");
    thumbPool.cancelByTag("main|");
    lb.renderKey = "";
    lb.presentedKey = "";
    lb.viewLocked = false;
    lb.loadToken++;
    lbStopAnim();
    resetLightboxTiles();
    clearLightboxBaseImage();
    lb.gpuTexture = null;
    try { gpuLb.setPinned(null); } catch (_) { /* ignore */ }
    lb.hasImage = false;
    lb.alpha = lb.talpha = 0;
    lb.tileMode = false;
    lb.baseFull = true;
    try { gpuLb.hide(); } catch (_) { /* ignore */ }
    ui.lbCanvas.hidden = true;
    ui.lbCanvas.classList.remove("is-visible");
    if (ui.lb2dCanvas) { ui.lb2dCanvas.hidden = true; ui.lb2dCanvas.classList.remove("is-visible"); }
    if (lb.url) { try { URL.revokeObjectURL(lb.url); } catch (_) { /* ignore */ } lb.url = null; }
    ui.lightbox.hidden = true;
    ui.lbImg.hidden = true;
    ui.lbImg.onload = null;
    ui.lbImg.onerror = null;
    ui.lbImg.removeAttribute("src");
    setLightboxBaseLoading(false);
    lbTiles.visibleLoading = false;
    if (ui.lbTileLoading) ui.lbTileLoading.hidden = true;
    ui.lbPlaceholder.hidden = true;
    ui.lbViewport.classList.remove("is-dragging");
    document.body.classList.remove("lb-open");
    // Opening the dialog set the background page inert for the focus trap.
    // Clear it before restoring focus, otherwise every control stays dead.
    const pageEl = document.querySelector(".page");
    if (pageEl) pageEl.inert = false;
    lb.drag = null;
    lb.touch = null;
    lb.pinch = null;
    const back = lb.prevFocus;
    lb.prevFocus = null;
    if (back && typeof back.focus === "function") {
      try { back.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
    }
    // Refresh the inspector preview after closing the lightbox (canonical
    // preview is usually cached by now, so this is instant).
    if (state.activeId != null) renderPreviewNow();
  }

  function lightboxNavigate(dir) {
    if (!lb.open) return;
    const list = lightboxItems();
    if (!list.length) return;
    let idx = list.findIndex((i) => i.id === lb.itemId);
    if (idx < 0) idx = 0;
    idx = (idx + dir + list.length) % list.length;
    lb.src = "orig";
    showLightboxItem(list[idx], dir);
  }

  function toggleLightboxSelection() {
    if (isBusy()) return;
    const item = lightboxItem();
    if (!item || !item.selectable) return;
    item.selected = !item.selected;
    syncItemSelectionDom(item);
    refreshStats();
    updateLightboxSelectBtn();
  }

  function inspectorHidden() {
    if (!ui.inspectorPanel) return false;
    try { return getComputedStyle(ui.inspectorPanel).display === "none"; } catch (_) { return false; }
  }

  function lightboxShowInfo() {
    if (!lb.open) return;
    const item = lightboxItem();
    closeLightbox();
    if (!item) return;
    if (isMobileViewport() || inspectorHidden()) {
      openSheet("inspector");
      return;
    }
    if (ui.exifPanel && typeof ui.exifPanel.scrollIntoView === "function") {
      try { ui.exifPanel.scrollIntoView({ block: "nearest", behavior: "smooth" }); } catch (_) { /* ignore */ }
    }
  }

  function lbPointerList() {
    if (!lb.touch) lb.touch = new Map();
    return [...lb.touch.values()];
  }

  // Pointer capture is deferred until a real drag starts: capturing on
  // pointerdown would retarget the follow-up click to the viewport and make a
  // plain click on the photo look like a click on the backdrop.
  function onLbPointerDown(e) {
    if (!lbHasImage()) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (!lb.touch) lb.touch = new Map();
    lb.touch.set(e.pointerId, { x: e.clientX, y: e.clientY });
    lb.justDragged = false;
    if (lb.touch.size === 1) {
      lb.drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: lb.x, oy: lb.y, moved: false, captured: false, lastX: e.clientX, lastY: e.clientY, lastT: nowMs(), vx: 0, vy: 0 };
      lb.pinch = null;
    } else if (lb.touch.size === 2) {
      for (const id of lb.touch.keys()) {
        try { ui.lbViewport.setPointerCapture(id); } catch (_) { /* ignore */ }
      }
      const pts = lbPointerList();
      lb.pinch = {
        dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1,
        scale: lb.scale || 1,
      };
      lb.drag = null;
      lb.justDragged = true;
    }
  }

  function onLbPointerMove(e) {
    if (!lb.open || !lb.touch || !lb.touch.has(e.pointerId)) return;
    lb.touch.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (lb.touch.size >= 2 && lb.pinch) {
      const pts = lbPointerList().slice(0, 2);
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const g = lbViewGeometry();
      const cx = midX - (g.rect.left + g.rect.width / 2);
      const cy = midY - (g.rect.top + g.rect.height / 2);
      const target = Math.min(LB_MAX_SCALE, Math.max(LB_MIN_SCALE, lb.pinch.scale * (dist / lb.pinch.dist)));
      setLightboxScale(target, cx, cy, "free");
      lb.justDragged = true;
      return;
    }
    if (lb.drag && lb.drag.id === e.pointerId) {
      const dx = e.clientX - lb.drag.sx;
      const dy = e.clientY - lb.drag.sy;
      if (!lb.drag.moved) {
        if (Math.abs(dx) + Math.abs(dy) <= 4) return; // still a click, not a drag
        lb.drag.moved = true;
        lb.justDragged = true;
        if (!lb.drag.captured) {
          lb.drag.captured = true;
          try { ui.lbViewport.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
        }
        ui.lbViewport.classList.add("is-dragging");
      }
      lb.x = lb.drag.ox + dx;
      lb.y = lb.drag.oy + dy;
      const t = nowMs();
      const dt = Math.max(1, t - (lb.drag.lastT || t));
      lb.drag.vx = (e.clientX - (lb.drag.lastX || e.clientX)) / dt;
      lb.drag.vy = (e.clientY - (lb.drag.lastY || e.clientY)) / dt;
      lb.drag.lastX = e.clientX;
      lb.drag.lastY = e.clientY;
      lb.drag.lastT = t;
      // Dragging follows the pointer 1:1; no spring while the finger is down.
      lbStopAnim();
      lb.tx = lb.x;
      lb.ty = lb.y;
      applyLightboxTransform();
    }
  }

  function onLbPointerUp(e) {
    if (!lb.touch || !lb.touch.has(e.pointerId)) return;
    lb.touch.delete(e.pointerId);
    try { ui.lbViewport.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    if (lb.touch.size < 2) lb.pinch = null;
    if (lb.touch.size === 1) {
      const rest = lbPointerList()[0];
      const id = [...lb.touch.keys()][0];
      lb.drag = { id, sx: rest.x, sy: rest.y, ox: lb.x, oy: lb.y, moved: true, captured: true };
    } else if (lb.touch.size === 0) {
      const drag = lb.drag;
      if (drag && drag.moved) {
        const vx = Math.max(-3, Math.min(3, drag.vx || 0));
        const vy = Math.max(-3, Math.min(3, drag.vy || 0));
        if (Math.hypot(vx, vy) > 0.12 && !lbReducedMotion()) {
          lb.tx = lb.x + vx * 140;
          lb.ty = lb.y + vy * 140;
          lbStartAnim(280);
        }
      }
      lb.drag = null;
      ui.lbViewport.classList.remove("is-dragging");
      if (drag && drag.moved) scheduleLightboxTileUpdate(0);
    }
  }

  function onLbWheel(e) {
    if (!lbHasImage()) return;
    e.preventDefault();
    const raw = Math.exp(-e.deltaY * 0.0015);
    const factor = Math.min(1.7, Math.max(0.6, raw));
    zoomLightboxBy(factor, e.clientX, e.clientY);
  }

  function onLbDblClick(e) {
    if (!lbHasImage()) return;
    if (lb.zoomMode === "fit") {
      const g = lbViewGeometry();
      const cx = e.clientX - (g.rect.left + g.rect.width / 2);
      const cy = e.clientY - (g.rect.top + g.rect.height / 2);
      lb.zoomMode = "free";
      setLightboxScale(1, cx, cy, "free");
    } else {
      lightboxFit();
    }
  }

  // --------------------------------------------------------- mobile sheets
  let openSheetName = null;

  function sheetIsOpen() {
    return !!openSheetName;
  }

  let prevSheetFocus = null;

  function openSheet(name) {
    const next = name === "inspector" ? "inspector" : "settings";
    const mobile = isMobileViewport();
    // Settings only slide in on mobile; the inspector drawer is also available
    // on mid-width desktops where the third column is collapsed.
    if (next === "settings" && !mobile) return;
    if (next === "inspector" && !mobile && !inspectorHidden()) return;
    if (!openSheetName) prevSheetFocus = document.activeElement;
    openSheetName = next;
    ui.settingsPanel.classList.toggle("is-open", next === "settings");
    ui.inspectorPanel.classList.toggle("is-open", next === "inspector");
    const panel = next === "inspector" ? ui.inspectorPanel : ui.settingsPanel;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    ui.sheetBackdrop.hidden = false;
    document.body.classList.add("sheet-open");
    const closeBtn = panel.querySelector(".sheet-close");
    if (closeBtn) { try { closeBtn.focus({ preventScroll: true }); } catch (_) { /* ignore */ } }
  }

  function closeSheet() {
    openSheetName = null;
    for (const panel of [ui.settingsPanel, ui.inspectorPanel]) {
      if (!panel) continue;
      panel.classList.remove("is-open");
      panel.removeAttribute("role");
      panel.removeAttribute("aria-modal");
    }
    if (ui.sheetBackdrop) ui.sheetBackdrop.hidden = true;
    document.body.classList.remove("sheet-open");
    if (prevSheetFocus && typeof prevSheetFocus.focus === "function") {
      try { prevSheetFocus.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
    }
    prevSheetFocus = null;
  }

  // -------------------------------------------------------------- keyboard
  function trapFocus(e, container) {
    if (!container || e.key !== "Tab") return false;
    const focusable = [...container.querySelectorAll(
      'button:not([disabled]):not([hidden]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )].filter((el) => el.offsetParent !== null);
    if (!focusable.length) { e.preventDefault(); return true; }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || !container.contains(active)) { e.preventDefault(); last.focus(); return true; }
    } else if (active === last || !container.contains(active)) {
      e.preventDefault(); first.focus(); return true;
    }
    return false;
  }

  function onKeyDown(e) {
    if (e.defaultPrevented) return;
    // Never hijack browser shortcuts (Ctrl+0 / Ctrl+1 / Ctrl+± …).
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Escape" && zipBusy && zipAbort) { e.preventDefault(); zipAbort.abort(); return; }
    if (lb.open) {
      if (trapFocus(e, ui.lightbox)) return;
      if (e.key === "Escape") { e.preventDefault(); closeLightbox(); return; }
      if (e.key === "ArrowLeft") { e.preventDefault(); lightboxNavigate(-1); return; }
      if (e.key === "ArrowRight") { e.preventDefault(); lightboxNavigate(1); return; }
      if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomLightboxBy(1.25); return; }
      if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomLightboxBy(0.8); return; }
      if (e.key === "0") { e.preventDefault(); lightboxFit(); return; }
      if (e.key === "1") { e.preventDefault(); lightboxActual(); return; }
      return;
    }
    if (e.key === "Escape" && sheetIsOpen()) { e.preventDefault(); closeSheet(); return; }
    if (sheetIsOpen()) {
      const panel = openSheetName === "inspector" ? ui.inspectorPanel : ui.settingsPanel;
      if (trapFocus(e, panel)) return;
    }
    const t = e.target;
    const tag = t && t.tagName;
    const textEntry = t && (tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable ||
      (tag === "INPUT" && t.type !== "checkbox" && t.type !== "radio"));
    if (textEntry) return;
    if (e.key === "Enter" || e.key === " ") {
      let item = null;
      const host = t && t.closest ? t.closest(".thumb-card, #fileRows tr[data-id]") : null;
      if (host) item = itemById(Number(host.dataset.id));
      if (!item && state.activeId != null && t && t.closest && t.closest(".thumb-grid, .ledger, #previewFrame")) {
        item = itemById(state.activeId);
      }
      // Space only opens from the preview frame; on cards/rows it is reserved
      // for scrolling and checkbox interaction.
      if (e.key === " " && !(t && t.id === "previewFrame")) item = null;
      if (item && item.meta && item.status !== "error") {
        e.preventDefault();
        openLightbox(item.id);
      }
    }
  }

  let resizeRaf = 0;
  function onWindowResize() {
    if (resizeRaf) return;
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    resizeRaf = raf(() => {
      resizeRaf = 0;
      if (!isMobileViewport() && openSheetName) closeSheet();
      syncMobileBar();
      if (lb.open) { lb.geoDirty = true; layoutLightbox(false); }
    });
  }

  // ---------------------------------------------------------------- events
  function bindEvents() {
    if (ui.langSeg) {
      ui.langSeg.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-lang]");
        if (!btn || btn.dataset.lang === I18N.lang) return;
        I18N.setLanguage(btn.dataset.lang);
      });
    }
    ui.pickBtn.addEventListener("click", pickFolder);
    ui.changeFolderBtn.addEventListener("click", () => {
      if (isBusy()) return;
      if (state.importMode) { try { ui.fileInput.click(); } catch (_) { /* ignore */ } }
      else pickFolder();
    });
    ui.rescanBtn.addEventListener("click", () => {
      if (isBusy() || !state.dirHandle) return;
      scanCurrent();
    });
    ui.startBtn.addEventListener("click", startProcessing);
    ui.cancelBtn.addEventListener("click", requestCancel);
    ui.cancelBtnMain.addEventListener("click", requestCancel);
    ui.summaryClose.addEventListener("click", hideSummary);
    ui.exportZipBtn.addEventListener("click", exportZip);
    ui.shareZipBtn.addEventListener("click", shareZip);
    if (ui.exportAgainBtn) ui.exportAgainBtn.addEventListener("click", restoreSummary);

    // import / export mode
    ui.importPickBtn.addEventListener("click", () => { if (!ui.importPickBtn.disabled) ui.fileInput.click(); });
    ui.fileInput.addEventListener("change", () => { importFiles(ui.fileInput.files); });
    ui.importModeBtn.addEventListener("click", () => setImportMode(true));
    ui.dirModeBtn.addEventListener("click", () => setImportMode(false));
    ui.resumeBtn.addEventListener("click", () => { resumeFolder(recentDirs[0]); });
    ui.recentList.addEventListener("click", (e) => {
      const b = e.target.closest("[data-recent-id]");
      if (!b) return;
      const entry = recentDirs.find((r) => r.id === b.dataset.recentId);
      if (entry) resumeFolder(entry);
    });

    // presets
    ui.presetSelect.addEventListener("change", () => {
      if (isBusy()) { renderPresetSelect(); return; }
      const id = ui.presetSelect.value;
      if (!id) return;
      applyPreset(id);
    });
    ui.presetSaveBtn.addEventListener("click", () => { if (!ui.presetSaveBtn.disabled) openPresetForm(); });
    ui.presetDeleteBtn.addEventListener("click", () => { if (!ui.presetDeleteBtn.disabled) deleteActivePreset(); });
    ui.presetForm.addEventListener("submit", submitPresetForm);
    ui.presetFormCancel.addEventListener("click", closePresetForm);
    ui.presetName.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); closePresetForm(); } });

    // mode
    ui.modeSeg.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-mode]");
      if (!b || b.disabled || settings.mode === b.dataset.mode) return;
      settings.mode = b.dataset.mode;
      commitSettings({ rows: true });
    });
    ui.edgeChips.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-val]");
      if (!b || b.disabled) return;
      const v = Number(b.dataset.val);
      if (settings.mode === "long_edge") settings.longEdge = v;
      else settings.shortEdge = v;
      commitSettings({ rows: true });
    });
    ui.edgeValue.addEventListener("input", () => {
      const v = readNum(ui.edgeValue);
      if (settings.mode === "long_edge") settings.longEdge = v;
      else settings.shortEdge = v;
      scheduleSettingsCommit({ rows: true });
    });
    ui.fitW.addEventListener("input", () => { settings.fitW = readNum(ui.fitW); scheduleSettingsCommit({ rows: true }); });
    ui.fitH.addEventListener("input", () => { settings.fitH = readNum(ui.fitH); scheduleSettingsCommit({ rows: true }); });
    ui.percentValue.addEventListener("input", () => { settings.percent = readNum(ui.percentValue); scheduleSettingsCommit({ rows: true }); });
    ui.percentChips.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-val]");
      if (!b || b.disabled) return;
      settings.percent = Number(b.dataset.val);
      commitSettings({ rows: true });
    });
    ui.noUpscale.addEventListener("change", () => { settings.noUpscale = ui.noUpscale.checked; commitSettings({ rows: true }); });

    // format
    ui.formatSeg.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-format]");
      if (!b || b.disabled || settings.format === b.dataset.format) return;
      settings.format = b.dataset.format;
      commitSettings({ rows: true });
    });
    ui.qualityRange.addEventListener("input", () => {
      const v = Math.round(Number(ui.qualityRange.value));
      settings.quality = Math.min(100, Math.max(1, Number.isFinite(v) ? v : 82));
      scheduleSettingsCommit({ rows: false });
    });
    ui.pngCompression.addEventListener("change", () => {
      if (ui.pngCompression.disabled) return;
      const v = ui.pngCompression.value;
      settings.pngCompression = ["default", "fast", "best"].includes(v) ? v : "default";
      commitSettings({ rows: false });
    });
    ui.bgColor.addEventListener("input", () => {
      settings.background = /^#[0-9a-fA-F]{6}$/.test(ui.bgColor.value) ? ui.bgColor.value.toLowerCase() : "#ffffff";
      scheduleSettingsCommit({ rows: false });
    });
    ui.engineSeg.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-engine]");
      if (!b || b.disabled || settings.engine === b.dataset.engine) return;
      settings.engine = b.dataset.engine === "wasm" ? "wasm" : "auto";
      commitSettings({ rows: false });
    });

    // output
    ui.outputSeg.addEventListener("change", (e) => {
      const r = e.target.closest('input[name="outputMode"]');
      if (!r || r.disabled) return;
      settings.outputMode = r.value === "subfolder" ? "subfolder" : "same";
      commitSettings({ rows: false });
    });
    ui.subfolderName.addEventListener("input", () => { settings.subfolder = ui.subfolderName.value; scheduleSettingsCommit({ rows: false }); });
    ui.suffixInput.addEventListener("input", () => {
      settings.suffix = ui.suffixInput.value;
      settings.suffixEdited = true;
      scheduleSettingsCommit({ rows: false });
    });
    ui.suffixReset.addEventListener("click", () => {
      if (ui.suffixReset.disabled) return;
      settings.suffixEdited = false;
      settings.suffix = buildAutoSuffix(settings);
      commitSettings({ rows: false });
      toast(t("后缀已按当前规则自动生成"), "info", 2000);
    });
    ui.recursiveToggle.addEventListener("change", () => {
      if (ui.recursiveToggle.disabled) return;
      settings.recursive = ui.recursiveToggle.checked;
      commitSettings({ rows: false });
      if (state.dirHandle && state.status === "ready") scanCurrent();
    });
    ui.resetBtn.addEventListener("click", () => {
      if (ui.resetBtn.disabled) return;
      resetSettingsToDefault();
    });
    ui.clearCacheBtn.addEventListener("click", () => {
      if (ui.clearCacheBtn.disabled) return;
      clearThumbCache();
    });

    // view switch (thumbnail contact sheet / ledger list)
    ui.viewSeg.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-view]");
      if (!b || b.disabled || isBusy()) return;
      const v = b.dataset.view === "list" ? "list" : "grid";
      if (settings.view === v) return;
      flushSettingsCommit();
      settings.view = v;
      saveSettings();
      applyView({ animate: false });
    });

    // selection + item activation (shared by the grid and the list)
    ui.selectAll.addEventListener("change", () => {
      if (isBusy()) return;
      const on = ui.selectAll.checked;
      ui.fileRows.classList.add("no-row-anim");
      ui.thumbGrid.classList.add("no-row-anim");
      for (const it of state.items) {
        if (!it.selectable) continue;
        it.selected = on;
        syncItemSelectionDom(it);
      }
      refreshStats();
    });
    const onSelectChange = (e) => {
      const cb = e.target.closest('input[data-role="select"]');
      if (!cb) return;
      const host = cb.closest("[data-id]");
      const item = host ? itemById(Number(host.dataset.id)) : null;
      if (!item) return;
      if (isBusy()) { cb.checked = item.selected; return; }
      item.selected = !!cb.checked && item.selectable;
      syncItemSelectionDom(item);
      refreshStats();
    };
    const onItemClick = (e) => {
      if (e.target.closest("input, label.check")) return;
      const host = e.target.closest("[data-id]");
      if (!host) return;
      const item = itemById(Number(host.dataset.id));
      if (item) setActiveItem(item.id);
    };
    const onItemDblClick = (e) => {
      if (e.target.closest("input, label.check")) return;
      const host = e.target.closest("[data-id]");
      if (!host) return;
      const item = itemById(Number(host.dataset.id));
      if (item && item.meta && item.status !== "error") openLightbox(item.id);
    };
    ui.fileRows.addEventListener("change", onSelectChange);
    ui.fileRows.addEventListener("click", onItemClick);
    ui.fileRows.addEventListener("dblclick", onItemDblClick);
    ui.thumbGrid.addEventListener("change", onSelectChange);
    ui.thumbGrid.addEventListener("click", onItemClick);
    ui.thumbGrid.addEventListener("dblclick", onItemDblClick);
    ui.thumbGrid.addEventListener("error", (e) => {
      const img = e.target;
      if (!img || !img.classList || !img.classList.contains("thumb-img")) return;
      const card = img.closest(".thumb-card");
      const item = card ? itemById(Number(card.dataset.id)) : null;
      if (!item) return;
      if (item.thumbUrl) { try { URL.revokeObjectURL(item.thumbUrl); } catch (_) { /* ignore */ } item.thumbUrl = null; }
      item.thumbState = "failed";
      patchCard(item);
    }, true);

    // inspector preview -> lightbox; EXIF collapse toggle
    ui.previewFrame.addEventListener("click", () => {
      if (state.activeId == null) return;
      const item = itemById(state.activeId);
      if (item && item.meta && item.status !== "error") openLightbox(item.id);
    });
    ui.exifToggle.addEventListener("click", () => {
      const item = state.activeId != null ? itemById(state.activeId) : null;
      if (!item || !item.meta) return;
      exifCollapsed = !exifCollapsed;
      renderExifPanel(item);
    });

    // lightbox
    ui.lbClose.addEventListener("click", closeLightbox);
    ui.lbPrev.addEventListener("click", () => lightboxNavigate(-1));
    ui.lbNext.addEventListener("click", () => lightboxNavigate(1));
    ui.lbZoomIn.addEventListener("click", () => zoomLightboxBy(1.25));
    ui.lbZoomOut.addEventListener("click", () => zoomLightboxBy(0.8));
    ui.lbZoomFit.addEventListener("click", lightboxFit);
    ui.lbZoom100.addEventListener("click", lightboxActual);
    ui.lbInfoBtn.addEventListener("click", lightboxShowInfo);
    ui.lbSelectBtn.addEventListener("click", toggleLightboxSelection);
    ui.lbCompare.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-lb-src]");
      if (!b || !lb.open) return;
      const src = b.dataset.lbSrc === "out" ? "out" : "orig";
      if (src === lb.src) return;
      const item = lightboxItem();
      if (src === "out" && !lightboxHasOutput(item)) return;
      lb.src = src;
      lb.zoomMode = "fit";
      lb.x = 0;
      lb.y = 0;
      refreshLightboxMeta();
      loadLightboxImage();
    });
    ui.lbStage.addEventListener("click", (e) => {
      if (lb.justDragged) { lb.justDragged = false; return; }
      const t = e.target;
      if (t === ui.lbCanvas) {
        // The canvas covers the whole viewport; only clicks outside the image
        // rectangle count as "blank space" and close the lightbox.
        const g = lbViewGeometry();
        const nx = (e.clientX - g.rect.left) / g.rect.width * 2 - 1;
        const ny = 1 - (e.clientY - g.rect.top) / g.rect.height * 2;
        if (nx < g.ndc[0] || nx > g.ndc[2] || ny > g.ndc[1] || ny < g.ndc[3]) closeLightbox();
        return;
      }
      if (t !== ui.lbStage && t !== ui.lbViewport && t !== ui.lbPlaceholder) return;
      closeLightbox();
    });
    ui.lbViewport.addEventListener("wheel", onLbWheel, { passive: false });
    ui.lbViewport.addEventListener("pointerdown", onLbPointerDown);
    ui.lbViewport.addEventListener("pointermove", onLbPointerMove);
    ui.lbViewport.addEventListener("pointerup", onLbPointerUp);
    ui.lbViewport.addEventListener("pointercancel", onLbPointerUp);
    ui.lbViewport.addEventListener("dblclick", onLbDblClick);
    ui.lbViewport.addEventListener("dragstart", (e) => e.preventDefault());

    // mobile bar + sheets
    ui.mobileSettingsBtn.addEventListener("click", () => openSheet("settings"));
    ui.mobileInfoBtn.addEventListener("click", () => openSheet("inspector"));
    ui.mobileExportBtn.addEventListener("click", exportZip);
    ui.mobileStartBtn.addEventListener("click", startProcessing);
    ui.settingsSheetClose.addEventListener("click", closeSheet);
    ui.inspectorSheetClose.addEventListener("click", closeSheet);
    ui.sheetBackdrop.addEventListener("click", closeSheet);

    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onWindowResize);
    window.addEventListener("orientationchange", onWindowResize);
  }

  // ------------------------------------------------------------------ init
  function setupCompat() {
    if (!supportsFSA) state.importMode = true;
  }

  function init() {
    try { I18N.apply(document); if (I18N.markActive) I18N.markActive(); } catch (_) { /* i18n is best-effort */ }
    setupCompat();
    gpuLb.setLostHandler(() => {
      lb.gpuTexture = null;
      lb.hasImage = false;
      lb.alpha = lb.talpha = 0;
      lbStopAnim();
      // The WebGPU context is permanently lost; reset the 2D fallback state
      // and reload through the <img> path. A later 2D-context attempt on the
      // same canvas is impossible, so the <img> renderer is the safe fallback.
      lbTiles.canvasCtx = null;
      lb.forceImg = true;
      try { ui.lbImg.hidden = true; } catch (_) { /* ignore */ }
      if (lb.open) loadLightboxImage();
    });
    gpuLb.init().then((ok) => {
      // If the lightbox was opened before WebGPU finished initializing it was
      // rendered with the <img> fallback; reload it into the GPU renderer.
      if (ok && lb.open && !lb.gpuTexture) loadLightboxImage();
    }).catch(() => { /* stays on <img> fallback */ });
    resolveActivePresetOnLoad();
    bindEvents();
    renderEmptyModeUI();
    renderSettings();
    refreshStats();
    renderPreviewInfo(null);
    renderExifPanel(null);
    runCacheMaintenance();
    loadRecentDirs().catch(() => { /* recent folders are best-effort */ });
    workerClient.ready().then(() => {
      wasmReady = true;
      document.documentElement.dataset.wasm = "ready";
      renderSettings();
    }).catch((err) => {
      wasmFailed = true;
      document.documentElement.dataset.wasm = "error";
      toast(t("处理核心初始化失败：{err}。请使用桌面版 Chrome / Edge 打开本页面。", { err: friendlyError(err) }), "error", 8000);
      renderSettings();
    });
    document.documentElement.dataset.appReady = "1";
  }

  // Debug / test hook: exposed for local files, localhost and explicit ?debug=1
  // only, so production builds do not expose worker pools / cache internals.
  const debugHookEnabled = location.protocol === "file:"
    || /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
    || /[?&]debug=1\b/.test(location.search);
  if (debugHookEnabled) window.__imgresizer = {
    cacheVersions: { thumb: THUMB_CACHE_VERSION, meta: META_CACHE_VERSION, exif: EXIF_CACHE_VERSION, tile: TILE_CACHE_VERSION },
    get state() { return state; },
    get settings() { return settings; },
    computeDims,
    sanitizeSuffix,
    sanitizeSubfolder,
    scanCurrent,
    startProcessing,
    pickUniqueName,
    workerClient,
    thumbPool,
    tileWorker,
    openLightbox,
    closeLightbox,
    openSheet,
    closeSheet,
    importFiles,
    exportZip,
    shareZip,
    buildZipBlob,
    runCacheMaintenance,
    clearThumbCache,
    setThumbCacheBudget(bytes) {
      const n = Number(bytes);
      if (Number.isFinite(n) && n > 0) {
        thumbCacheBudget = n;
        thumbCacheBudgetOverridden = true;
      } else {
        thumbCacheBudget = THUMB_CACHE_LIMIT;
        thumbCacheBudgetOverridden = false;
      }
      return thumbCacheBudget;
    },
    get cacheStats() { return { ...cacheStats }; },
    get thumbCacheBudget() { return thumbCacheBudget; },
    get lightboxRenderer() { return gpuLb.isEnabled() ? "gpu" : "img"; },
    get bench() { return benchEvents.slice(); },
    resetLightboxTiles,
    get lightboxView() {
      return {
        scale: lb.scale, x: lb.x, y: lb.y, alpha: lb.alpha,
        mode: lb.zoomMode, hasTexture: !!lb.gpuTexture, gpuKey: lb.gpuKey,
        gpuCache: gpuLb.cacheSize, viewLocked: lb.viewLocked,
        renderKey: lb.renderKey, presentedKey: lb.presentedKey, forceImg: lb.forceImg,
        tileMode: lb.tileMode, baseFull: lb.baseFull,
        baseW: lb.baseW, baseH: lb.baseH,
        tileSourceKey: lbTiles.sourceKey, tileMeta: lbTiles.meta ? {
          cols: lbTiles.meta.cols, rows: lbTiles.meta.rows,
          dec_w: lbTiles.meta.dec_w, dec_h: lbTiles.meta.dec_h,
          src_w: lbTiles.meta.src_w, src_h: lbTiles.meta.src_h,
          tile: lbTiles.meta.tile || TILE_SIZE,
          codec: lbTiles.meta.codec, alpha: !!lbTiles.meta.alpha, mime: lbTiles.meta.mime,
          tiles: Array.isArray(lbTiles.meta.tiles) ? lbTiles.meta.tiles.length : 0,
        } : null,
        tileBuilding: lbTiles.building, tileFailed: lbTiles.failed,
        bandPending: lbTiles.bandQueuedTiles.size,
        bandQueue: lbTiles.bandQueue.length,
        bandComplete: lbTiles.bandComplete,
        placeholderBlur: lb.placeholderBlur,
        baseLoading: lb.baseLoading,
        tileStrength: lightboxTileLayerStrength(),
        tileLoading: lbTiles.visibleLoading,
        tilePending: lbTiles.pending.size,
        tileMemory: lbTiles.canvasBitmaps.size,
        tileMissing: lbTiles.missing.size,
        canvasVisible: (!ui.lbCanvas.hidden && ui.lbCanvas.classList.contains("is-visible"))
          || (!!ui.lb2dCanvas && !ui.lb2dCanvas.hidden && ui.lb2dCanvas.classList.contains("is-visible")),
      };
    },
  };

  // Split site builds fetch worker source and WASM as separate cached assets.
  // The standalone single-file build has everything inline and skips this.
  async function preloadSplitAssets() {
    for (const el of [ui.workerSrc, ui.thumbWorkerSrc]) {
      if (!el || el.textContent.trim()) continue;
      const src = el.dataset && el.dataset.src;
      if (!src) continue;
      try {
        const r = await fetch(src);
        if (r.ok) el.textContent = await r.text();
      } catch (_) { /* file:// preview or offline: inlined workers stay empty */ }
    }
  }

  preloadSplitAssets().then(init, () => init());
})();
