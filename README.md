# ImgResizer Web — 本地图片压印台

把原来的 Python 小工具 `ImgResizer.exe` / `JpgConverter.exe` 重写成一个**单文件 WASM 网页工具**：
选中一个图片文件夹 → 全选 → 按短边/长边/限定框/百分比缩放，或只转格式 → 自动摆正 EXIF 方向、剥离 EXIF/GPS 等元数据 → 写回原目录或子文件夹。
无法写入目录的浏览器（手机、平板等）会自动切换为**导入 → 处理 → 导出 ZIP / 分享**模式。

- **成品文件**：`dist/ImgResizer.html`（约 3.6 MB，WASM、字体、CSS、JS 全部内联，无需联网、无外部请求）
- **图片不离开本机**：读取、缩放、编码、写盘都在浏览器本地完成
- **不覆盖原图**：重名自动追加 `_1`、`_2` …
- **多语言**：自动跟随浏览器语言，内置简体中文 / English / Español，其他语言回退 English；右上角 `AUTO / ZH / EN / ES` 可手动切换并记住选择（`AUTO` 恢复跟随浏览器），也支持 `?lang=zh-CN|en|es` 或 `localStorage["imgresizer-lang"]`

![ImgResizer Web 界面（1320×880）](docs/screenshot.png)

## 使用方法

### 桌面文件夹模式（Chrome / Edge）

1. 用**桌面版 Chrome 或 Edge**（Chromium 86+，建议最新版）双击打开 `dist/ImgResizer.html`。
   Chromium 把本地 `file://` 页面视为安全上下文，File System Access API 可直接使用；也可以放到任意 `https://` 或 `http://localhost` 下。
2. 点击「选择图片文件夹」，在系统弹窗中选中图片目录，并允许浏览器「查看/编辑文件」。
   下次打开页面时，空状态会提供「继续上次文件夹」以及最近使用过的文件夹（最多 5 个，句柄保存在本机 IndexedDB）。
3. 工具会扫描支持的图片（JPG / PNG / WebP / BMP / GIF / TIFF），读取尺寸并按 EXIF 方向修正显示宽高；无法解码的文件会标记「无法读取」并自动取消勾选。选好文件夹后默认以**缩略图封面墙**展示，图片在滚动到附近时逐张懒加载；TIFF 这类浏览器无法直接预览的格式显示格式占位（不影响处理）。右上角可在「缩略图 / 列表」之间切换，选择会随设置保存。
4. 勾选要处理的图片（默认全选，可单独取消，或用全选复选框一键全选/取消全选）。
5. 在左侧设定规则（顶部可保存 / 切换配方，见下）：
   - **尺寸规则**：短边 / 长边（默认短边 1920 px）、限定框（宽×高，留空表示不限制）、百分比、不缩放；「不放大」默认开启，小于目标的图保持原尺寸。
   - **格式与质量**：保持原格式 / JPEG / PNG / WebP；JPEG、WebP 使用质量滑块（1–100，默认 82）。透明图输出 JPEG 时按指定底色填充（默认白色）；PNG、WebP 保留透明通道。
   - **PNG 压缩**：输出 PNG 时可选「标准 / 快速 / 最小体积」，对应 WASM 侧 PNG 编码器的压缩档位（浏览器原生引擎不支持该档位，会忽略）。
   - **处理引擎**：`自动 · 原生优先`（默认）优先调用浏览器原生编解码（`createImageBitmap` + `OffscreenCanvas`），更快、更省内存；TIFF 或原生失败时自动回退到 WASM Lanczos3，结果里会标注「回退」。`精细 · Lanczos3` 强制全部走 Rust/WASM。
   - **输出位置**：同目录加后缀，或写入子文件夹（如 `resized/`）；可递归读取子文件夹并保持目录结构。文件名后缀可手改，也可点「自动」按当前规则生成。
6. 点击左下角「开始处理」（固定在设置栏底部，无需滚动寻找）。处理完成后会显示摘要；点击任意缩略图或列表行可在右侧检视窗预览输出效果，并查看原始/输出尺寸、格式、文件名与 **EXIF 元数据面板**（按相机与镜头 / 曝光与色彩 / 时间记录 / 图像信息 / GPS 位置分组，GPS 附带十进制度数；MakerNote 会跳过并提示）。
7. **大图预览（Lightbox）**：双击任意缩略图卡片或列表行，或点击右侧检视窗的预览框打开。支持滚轮缩放、拖动平移、双击切换 100% / 适应、`+` / `-` 缩放、`0` 适应、`1` 原始像素、`←` `→` 切换图片、`Esc` 关闭、单击图片以外的空白处关闭（单击图片本身不会退出）；处理完成后可在顶部切换「原图 / 输出结果」对比，底部可切换「勾选此图」或跳到 EXIF 信息。
8. **配方预设**：顶部「配方」下拉内置「标准 1920」「网页 WebP 1600」「缩略图 800」三套规则；点「保存…」可把当前设置另存为自定义配方（最多 40 个，保存在 `localStorage`），「删除」删除当前自定义配方。修改了配方中的任意参数后，保存按钮与「设置已自动保存」指示会提示「配方已修改」。
9. **本地缓存（IndexedDB）**：三类数据都持久化在本机，重新打开页面或再次选择同一文件夹时直接命中，不再重读文件头、不再重算缩略图：
   - **图片信息**（`meta`）：扫描时探测到的格式、宽高、EXIF 方向、像素数（含「无法读取」的判定）。
   - **缩略图**（`thumbs`）：封面墙缩略图（WebP），由独立 Worker 生成。
   - **EXIF**（`exif`）：检视窗解析出的 EXIF 字段列表。

   缓存键包含 `版本 | 文件夹 | 相对路径 | 文件大小 | 修改时间 | 尺寸/规格`，所以文件内容或位置变化会自动失效，不同文件夹里的同名同大小文件不会串图。左下角显示缓存占用与图片信息条数，可一键清除全部本地缓存（当前画面保留）。
   - **自动清理**：以「容量预算 + LRU」为主——缩略图预算默认 200 MB（若浏览器配额较小则取其 5%，下限 32 MB），超出后按最近使用时间淘汰到预算的 80%；启动时在空闲阶段清理超过 90 天未访问的冷条目，以及旧版本格式的遗留条目；`lastUsed` 刷新做了 24 小时节流以减少写入；首次选目录 / 导入时会请求 `navigator.storage.persist()` 降低被浏览器整体回收的概率。

### 导入导出模式（手机 / 平板 / 不支持目录写入的浏览器）

- 点击空状态底部的「或导入图片文件」，或在不支持 `showDirectoryPicker` 的浏览器里自动进入。
- 选择图片 → 扫描 → 设定规则 → 点击「开始处理并准备导出」（移动端底部栏为「开始」）。
- 处理结果保存在内存中，完成后摘要栏出现「下载 ZIP」与「分享」（支持 `navigator.share` 文件分享时显示）。ZIP 为无压缩打包（图片本身已压缩），文件名 UTF-8，重名自动追加序号。
- 导入模式不会写回任何目录，也不会改动原始文件。

### 界面布局

- **单屏工作台**：桌面宽屏（宽度 ≥ 981 px 且高度 ≥ 520 px）下整页不出现上下滚动条；顶部标题/配方区压缩为紧凑一行，左侧设置栏、中间文件区（缩略图墙或列表）、右侧检视窗各自在内部滚动，底部页脚始终可见。
- **响应式**：宽度 ≥ 1301 px 时三栏并排（设置 / 文件区 / 检视窗）；981–1300 px 时检视窗列折叠，可在 Lightbox 里点「EXIF 信息」以右侧抽屉打开检视窗；≤ 760 px 切换为移动布局——底部固定操作栏（设置 / 信息 / 导出 / 开始），设置与检视窗改为底部抽屉（带遮罩与「完成」按钮）。
- **缩略图封面墙**：选好文件夹后默认视图。每张卡片显示缩略图、勾选框、格式角标、序号、文件名、预计尺寸与文件大小；处理完成后卡片原地更新为完成状态和输出大小。缩略图由 `web/thumb-worker.js` 独立 Worker 池解码并按 EXIF 方向摆正、缩到最长边 240 px（高 DPR 为 360 px）后以 WebP Object URL 呈现，不占用 WASM 实例。
- **滚动策略**：窄窗口（< 981 px）或特别矮的窗口（< 520 px）回退为普通整页滚动，避免面板被压得不可用。

### 行为约定

- **保持原格式**：JPG → JPG，PNG → PNG，WebP → WebP；BMP / GIF / TIFF 没有简单的同格式编码路径，统一输出 PNG（保留透明与无损像素）。GIF 只处理第一帧。
- **元数据**：输出由原始像素重新编码，EXIF、GPS、XMP、ICC 等一律不写入；处理前先按 EXIF Orientation 摆正。**所以即使不缩放、不转格式，重新保存后文件也会变成“干净”的图。**
- **处理顺序与并行**：解码/编码由 Worker 池并行执行（桌面 2–4 个、移动端 / 导入模式 1–2 个），写入与命名按文件列表顺序串行提交，保证 `_1`、`_2` 序号和进度顺序确定；点「停止」后不再派发新图片，已在处理的图片完成后停止。
- **重名保护**：写入前检查目标是否已存在，存在则依次尝试 `名称_1.ext`、`名称_2.ext` …；原文件永不覆盖。若后缀为空且同格式同目录，也会自动落到 `_1`。
- **子文件夹模式**：递归扫描时会跳过根目录下与输出子文件夹同名的文件夹，避免把上次的输出再次处理。
- **安全限制**：单张图片解码上限约 1 亿像素（100 MP）；更大的图会报错跳过。
- **浏览器支持**：目录写回模式仅支持实现了 File System Access 目录写入的 Chromium 桌面浏览器（Chrome / Edge / Opera；Brave 需开启 flag）。其他浏览器自动进入导入导出模式，页面顶部会显示提示。
- 设置与配方保存在浏览器 `localStorage` 中；文件夹句柄、图片信息缓存、缩略图缓存、EXIF 缓存与缩略图索引保存在 IndexedDB（`imgresizer-web`，v3：`handles` / `meta` / `thumbs` / `exif` / `kv` / `cacheIndex`）中。

## 从源码构建

依赖：

- Rust stable（`rustup`），已安装 `wasm32-unknown-unknown` target：
  `rustup target add wasm32-unknown-unknown`
- Node.js 18+（仅构建/测试用，无 npm 依赖）

```powershell
# 1. 编译 Rust/WASM 并内联生成站点产物
node scripts/build.mjs
# 产物: dist/index.html（zh-CN）、dist/en/index.html、dist/es/index.html、dist/ImgResizer.html（单文件离线版）

# 只重新打包（WASM 未改动时）
node scripts/build.mjs --skip-cargo

# 绑定自定义域名后重新构建（canonical / hreflang / Open Graph / sitemap 均使用该地址）
SITE_URL=https://your.domain node scripts/build.mjs --skip-cargo
```

`scripts/build.mjs` 会依次：调用 `cargo build --release --target wasm32-unknown-unknown`，读取 `web/index.html` 并把 `web/fonts.css`（可选）、`web/style.css`、`web/worker.js`、`web/thumb-worker.js`、WASM 的 Base64、`web/app.js` 替换进占位符；随后读取 `web/seo.json`，为 zh-CN / en / es 分别生成 `<head>`（description、canonical、hreflang、Open Graph / Twitter Card、WebApplication JSON-LD、favicon），输出 `dist/index.html`、`dist/en/index.html`、`dist/es/index.html`（各自强制对应语言）与单文件离线版 `dist/ImgResizer.html`（保留自动检测浏览器语言），并生成 `dist/robots.txt`、`dist/sitemap.xml`、`dist/og-cover.png`（取自 `docs/screenshot.png`）和 `dist/favicon.svg`。`SITE_URL` 未设置时默认为 `https://imgresizer.disboi.com`。

## 部署（Cloudflare Workers + 静态资源 / Workers Builds）

Cloudflare 已把 Workers 与 Pages 合并到同一个入口，新静态站点推荐直接用 Workers Static Assets（Pages 仍可用，但只是维护模式）：

- 仓库根目录的 `wrangler.toml` 已声明 `[assets] directory = "./dist"`，无需 Worker 脚本。
- 控制台「Workers & Pages → 创建 → 连接到 Git」选本仓库：
  - 构建命令：留空
  - 部署命令：`npx wrangler deploy`
  - 预览命令：`npx wrangler preview`（默认，可关预览构建）
  - 预览构建 / Cloudflare Access 按需开关
- 每次 push 到 `main` 自动构建部署，其他分支生成 Preview；仓库已提交 `dist/`，改完源码后在本地重新构建再提交。
- 默认 canonical / sitemap 指向 `https://imgresizer.disboi.com`；换域名时执行 `SITE_URL=https://新域名 node scripts/build.mjs --skip-cargo` 重新构建并提交 `dist/`。
- 多语言静态 URL：`/`（zh-CN）、`/en/`、`/es/`，各带独立 `lang`、title、description、canonical、hreflang 与 JSON-LD；运行时切换语言在站点页之间跳转，单文件离线版仍用 `localStorage` + 浏览器语言。
- 上线后在 Google Search Console / Bing Webmaster Tools 提交 `sitemap.xml`。

字体（`web/fonts.css`）是从 Google Fonts 抓取的拉丁子集（Fraunces、IBM Plex Mono、IBM Plex Sans）和页面标题用字的思源宋体（Noto Serif SC）子集，以 Base64 内嵌。需要重新生成时：

```powershell
node scripts/fetch-fonts.mjs   # 需要联网；生成 web/fonts.css 与中间文件 web/fonts/*.woff2
```

若删除 `web/fonts.css`，构建仍可成功，页面会回退到系统字体（宋体 / 微软雅黑 / Consolas）。

## 测试

```powershell
# 1. Rust 核心逻辑（Node 直接实例化 WASM；输出到 tests/out）
node scripts/test-core.mjs

# 2. 浏览器端到端测试（无头 Chrome + CDP + 页面内 File System Access 模拟句柄）
#    默认直接打开本地单文件 dist/ImgResizer.html（file://，1366×768 视口）
node scripts/e2e-test.mjs
# 如需通过 HTTP 验证，先启动静态服务器并指定 APP_URL：
#   python -m http.server 8765 --bind 127.0.0.1
#   $env:APP_URL = "http://127.0.0.1:8765/dist/ImgResizer.html"; node scripts/e2e-test.mjs

# 3. 用 Pillow + zipfile 校验 e2e 输出（尺寸、方向、透明、WebP、EXIF 剥离、重名 _1、ZIP 等）
python scripts/verify-outputs.py

# 4. WebGPU 灯箱冒烟测试（SwiftShader 适配器，验证 GPU 渲染路径而非 <img> 回退）
node scripts/gpu-lightbox-test.mjs

# 5. 真实大目录「正在检测图片信息」性能探针（只读前 256 KB 文件头；可传目录路径）
node scripts/real-dir-perf.mjs "D:\photos\your-folder"

# 6. 多语言与静态 SEO 冒烟：zh-CN / en / es / 其它语言回退 en，含动态摘要文案、
#    独立多语言页面的 canonical/hreflang/JSON-LD/robots/sitemap 与语言切换跳转
node scripts/i18n-smoke.mjs
```

- `scripts/make-fixtures.py` 生成测试图片（需要 Pillow）。
- `tests/mock-fs.js` 是页面内的目录句柄模拟层，让自动化测试无需人工点系统目录选择框即可跑完整流程；真实选择目录只需用户点击一次按钮，协议与页面逻辑完全一致。
- 端到端测试覆盖：
  - **场景 1–3**：扫描/跳过隐藏文件与非图片、EXIF Orientation=6 的显示与输出、无权/损坏图片标记、同目录缩放、WebP 重编码、透明底填白/保留透明、子文件夹 + 递归 + 保持目录结构、跳过输出子目录、二次运行重名追加 `_1`、不缩放仅清理（BMP/GIF/TIFF → PNG）、后缀自动规则；缩略图 Worker 懒加载、方向校正、TIFF 占位；缩略图↔列表切换与持久化；1366×768 下整页不滚动。
  - **场景 4**：内置/自定义配方的应用、保存、脏标记与删除；EXIF 检视面板（分组字段、方向中文描述、GPS 十进制度数、收起/展开、无 EXIF 提示）；Lightbox（双击打开、真实鼠标单击图片不关闭、双击切换 100%/适应、拖动平移不误关、点击空白处关闭、缩放按钮、键盘切换、勾选切换、TIFF 占位、Esc 关闭、原图/输出对比）；`wasm` 引擎强制走 WASM 与 `auto` 引擎原生优先（TIFF 回退 WASM）；PNG 压缩档位保存与输出。
  - **场景 5**：导入模式（不写回目录）导入 → 处理 → 结果 blob → 构建并下载 ZIP（`tests/out/e2e/s5-export.zip` 由 Pillow/zipfile 校验）→ Lightbox 输出对比。
  - **场景 6**：390×844 移动端布局（底部操作栏、设置/检视底部抽屉、遮罩与关闭、导入流程、导出按钮出现、Lightbox 适配视口且保持方向比例、无横向溢出）。
  - **场景 7**：1100 px 中等宽度（检视窗列折叠时由 Lightbox 的「EXIF 信息」打开右侧抽屉）。
  - **场景 8**：本地缓存——首次扫描写入图片信息与缩略图；刷新后重开同一文件夹图片信息/缩略图全部命中（`inspectMisses === 0`、`thumbMisses === 0`），损坏文件与自动勾选状态从缓存还原；不同文件夹中同名同大小同时间的文件互不串图；同目录同大小但 `lastModified` 变化时重新检测并刷新缩略图；启动维护清理旧版本键与 100 天未访问条目并保留活跃条目；缩小预算触发 LRU 淘汰缩略图（不影响图片信息缓存）；「清除缓存」清空三类缓存。
  - **场景 9**：处理中途「停止」——在途图片完成后停止、其余跳过、摘要显示「已停止」、界面恢复可再次开始；再次运行处理完剩余图片且首轮产物保留（重名追加 `_1`）。
  - **设置持久化**：旧版/非法 `view` 值回退为缩略图视图。
- `scripts/test-core.mjs` 另外覆盖 `exif` 导出（字段、GPS 十进制度数、无 EXIF 与垃圾输入）与 `pngCompression`（default/fast/best 与非法值）。

> 说明：系统原生的 `showDirectoryPicker()` 对话框无法在无头自动化中点击，因此脚本用同接口的模拟句柄验证页面逻辑；真实目录选择需要人在 Chrome/Edge 里点一次。无头 Chrome 中的 `<a download>` 下载不会落盘，ZIP 内容通过页面内同一 `buildZipBlob()` 生成后由 Node 写出并用 Python `zipfile` 校验。

## 目录结构

```
Cargo.toml / .cargo/config.toml   Rust crate 与 wasm SIMD 编译选项
src/lib.rs                        WASM 核心：ABI（alloc/dealloc/inspect/exif/process）+ 解码/EXIF 摆正/缩放/编码
web/index.html                    页面骨架、内联占位符、Lightbox、移动底栏与抽屉
web/style.css                     视觉样式（editorial darkroom / print ledger）+ 响应式与移动抽屉
web/app.js                        UI 状态、File System Access、导入导出、Worker 池、预设、EXIF、Lightbox、ZIP
web/worker.js                     Web Worker：持有 WASM，原生引擎（createImageBitmap/OffscreenCanvas）与 WASM 回退
web/thumb-worker.js               缩略图专用 Worker：离屏解码、缩放并编码 WebP/PNG
web/i18n.js                       离线多语言运行时（zh-CN / en / es）与 SEO meta 同步
web/seo.json                      多语言 SEO 文案（title / description / ogLocale / features）
web/favicon.svg                   favicon（构建时内联为 data URI 并输出到 dist/）
web/fonts.css                     内嵌字体（由 fetch-fonts.mjs 生成）
scripts/build.mjs                 构建多语言站点产物与离线单文件
scripts/fetch-fonts.mjs           抓取字体子集
scripts/i18n-smoke.mjs            多语言与静态 SEO 冒烟测试
scripts/test-core.mjs             WASM 核心测试
scripts/e2e-test.mjs              浏览器端到端测试
scripts/cdp.mjs                   极简 CDP 测试辅助
scripts/make-fixtures.py          生成测试图片
scripts/verify-outputs.py         Pillow + zipfile 校验 e2e 输出
tests/mock-fs.js                  页面内目录句柄模拟（供 e2e 测试注入）
tests/fixtures/                   测试图片夹具
tests/out/                        测试输出（运行测试后生成）
dist/index.html                   zh-CN 站点首页（Pages 部署入口）
dist/en/index.html                en 静态页
dist/es/index.html                es 静态页
dist/ImgResizer.html              单文件离线版（自动检测浏览器语言）
dist/robots.txt / sitemap.xml     抓取规则与多语言站点地图
dist/og-cover.png                 社交分享封面图（1320×880）
dist/favicon.svg                  favicon 静态文件
```

## 技术说明

- **WASM 核心**：Rust 直接导出 C ABI（`alloc` / `dealloc` / `inspect` / `exif` / `process` / `result_ptr` / `result_len`），没有 wasm-bindgen / wasm-pack，产物更小、构建链更短。
  - 解码：`image` 0.25（jpeg / png / webp / bmp / gif / tiff）。
  - EXIF 方向：`kamadak-exif` 读取 Orientation 1–8 后对图像做翻转/旋转；随后统一为 RGB8 或 RGBA8。
  - 缩放：`fast_image_resize` 6（Lanczos3，带 alpha 感知），开启 `+simd128`。
  - 编码：JPEG（`image` 自带编码器，透明图先按底色混合）、PNG（无损，保留 alpha，支持 default/fast/best 三档压缩）；**WebP 有损编码**由核心返回 RGBA 原始像素，Worker 用 `OffscreenCanvas.convertToBlob({type:'image/webp', quality})` 完成。
  - EXIF 导出：`exif` 导出把标准 EXIF 字段格式化为 `{id, tag, ifd, value}` 列表（跳过 MakerNote，长值截断），并补充 GPS 十进制度数字段（id 90001/90002）；结果协议同上。
  - 结果协议：`[meta_len u32 LE][payload_len u32 LE][meta JSON][payload]`。
  - 单张超过 100 MP 时在解码前拒绝；WASM 若发生 trap，Worker 会自动重新实例化，后续图片继续处理。
- **Worker**：
  - `web/worker.js` 从内联 `<script id="worker-src" type="text/plain">` 经 Blob URL 创建，不产生网络请求；`file://` 下同样可用。每个 Worker 持有独立 WASM 实例，同时支持 `native` 请求：用 `createImageBitmap(file, {imageOrientation:'from-image', resizeWidth, resizeHeight})` + `OffscreenCanvas` 直接完成 jpeg/png/webp/bmp/gif → jpeg/png/webp，失败时在同一 Worker 内回退 WASM 并在 `meta.fallback` 记录原因。
  - `web/thumb-worker.js` 同样由内联脚本创建，负责三种请求：`thumb`（缩略图 WebP/PNG）、`preview`（检视窗预览）、`decode`（只解码并把 `ImageBitmap` 转移给页面，供 WebGPU 灯箱上传纹理）；检视窗预览和灯箱解码在 Worker 中完成，主线程不再调用 `createImageBitmap` / `canvas.toBlob`。
  - WASM 只在启动时解码 base64 并 `WebAssembly.compile()` 一次，编译后的 `Module` 通过结构化克隆分享给各 Worker；Worker 按需懒启动（初始 1 个，处理时扩到目标池大小），`readResult()` 返回线性内存视图而非再拷贝整块 payload。
- **预览与缩略图**：检视窗预览与封面墙缩略图都走 `thumb-worker.js` Worker 池；预览请求插队优先，桌面并发上限 4、移动 / 导入模式 1，封面墙用 `IntersectionObserver` 懒加载。检视窗预览只在影响预览的设置（模式、尺寸、格式、底色、不缩放）变化时才重新生成，拖动质量滑块不再重解码。
- **检测图片信息**：同一轮扫描用**一个**只读事务批量读取全部 `meta` 缓存键，未命中的探测结果攒批（每 48 条）用一个读写事务写入；每张图完成只把结果入队，`requestAnimationFrame` 每帧最多更新一次卡片、统计和进度；热路径不再调用 `getBoundingClientRect()`（由 `IntersectionObserver` 判断可见性）；目录遍历的 `getFile()` 有 8 路并发；排序复用一个 `Intl.Collator`。
- **本地缓存**：IndexedDB `imgresizer-web`（v3）中 `meta`（扫描探测结果，键 `i1|文件夹|路径|大小|mtime`）、`thumbs`（缩略图 Blob，键 `t2|文件夹|路径|大小|mtime|side`）、`exif`（解析结果，键 `x2|文件夹|路径|大小|mtime|宽x高`）与轻量索引 `cacheIndex`（`key → {bytes,lastUsed}`）；启动时 `runCacheMaintenance()` 不再把全部缩略图 Blob 读进内存，而是用键游标清理无索引残留，再按 90 天未访问 / 200 MB 或配额 5% 的预算做 LRU 淘汰（超限后回收到 80%）；`lastUsed` 仅在超过 24 小时时回写；文件修改时间进入缓存键，文件变化自动 miss。升级到 v3 时清空旧版无索引缩略图。`tests/mock-fs.js` 为模拟文件提供固定 `lastModified`（也可按文件指定），以便测试缓存命中与失效。
- **Lightbox**：支持 WebGPU 与 `<img>` 双渲染器。WebGPU 可用时用一张纹理四边形着色器显示图片（仅显示、不编辑），纹理走「缓存 → 缩略图 → 最长边约 2048 预览 → 全分辨率」渐进替换并交叉淡入，前后各一张邻居图预取，纹理 LRU 预算 320 MB，全分辨率纹理最高 256 MB（36 MP 照片约 144 MB 可容纳）；命中预取预览纹理时只作为首帧显示，仍会继续解码全图纹理（不会因命中缓存而提前结束）；当前不是全图纹理（包括尚未出图）时点 100% 会立即改用 `<img>` 原图回退，保证切换后 100% 也清晰；新图片/新来源的首帧才建立适应视图，后续预览→全图纹理升级只换像素，用户显式缩放后不会被晚到的异步纹理重置回“适应”；`device.lost` 或任何 GPU 初始化失败自动回退 `<img>`，无头 Chrome 默认走回退路径。所有缩放/平移统一为「目标值 + 指数平滑」单 rAF 循环：滚轮以光标为锚点累积目标缩放（τ≈85 ms），双击 / 100% / 适应带锚点过渡（τ≈210 ms），拖动 1:1 跟手并在松手后按速度惯性滑行，切换图片方向性滑入淡入，尊重 `prefers-reduced-motion`；指针按下不立即捕获，移动超过 4px 才确认为拖拽，因此单击图片不会误关，点击图片外的空白（GPU 模式下按图像矩形判断）或 `Esc` 才关闭；原图/输出对比在目录模式回读已写入的文件句柄，在导入模式直接使用内存 Blob。
- **页面流畅性**：灯箱打开时隐藏 `.grain` 全屏混合层并移除 `backdrop-filter: blur`；扫描 DOM 更新合批；缩略图卡片与表格行使用 `content-visibility: auto`；大目录封面墙分批追加渲染；`commitSettings()` 只在配方真正变化时重绘预览；处理开始只 patch 状态而不重建整墙。
- **内存与 ZIP**：处理管线加入在途像素预算（约 64 MP，按**输出**像素计，避免 36 MP 原图被误判为超大而串行），预算用 `try/finally` 保证任何异常都释放，主提交循环也有异常兜底，不会留下永久 `processing`；等待唤醒改为广播。Rust 侧用 `into_rgba8()` 消费式取像素、Worker 直接读 WASM 内存视图；ZIP 由多个 `Blob` 分片拼装（含各文件 Blob），不再一次性申请整批连续数组。
- **已知边界**：不支持 HEIC / AVIF / 动画 WebP / GIF 多帧；输出目录必须是用户有写权限的位置；超大目录（数千张）会在第一次扫描时逐张读取 256 KB 文件头用于探测宽高与 EXIF 方向，EXIF 面板读取文件前 1 MB；WebGPU 仅在安全上下文可用，纹理单边上限通常 8192–16384，超限图片停在预览级或回退 `<img>`。
- **已知边界**：不支持 HEIC / AVIF / 动画 WebP / GIF 多帧；输出目录必须是用户有写权限的位置；超大目录（数千张）会在第一次扫描时逐张读取 256 KB 文件头用于探测宽高与 EXIF 方向，EXIF 面板读取文件前 1 MB。
