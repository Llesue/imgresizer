# ImgResizer Web — 本地图片压印台

把原来的 Python 小工具 `ImgResizer.exe` / `JpgConverter.exe` 重写成一个**单文件 WASM 网页工具**：
选中一个图片文件夹 → 全选 → 按短边/长边/限定框/百分比缩放，或只转格式 → 自动摆正 EXIF 方向、剥离 EXIF/GPS 等元数据 → 写回原目录或子文件夹。
无法写入目录的浏览器（手机、平板等）会自动切换为**导入 → 处理 → 导出 ZIP / 分享**模式。

- **成品文件**：`dist/ImgResizer.html`（约 4.3 MB，WASM、字体、CSS、JS 全部内联，无需联网、无外部请求）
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
3. 工具会扫描支持的图片（JPG / PNG / WebP / BMP / GIF / TIFF），读取尺寸并按 EXIF 方向修正显示宽高（文件头较长时会自动扩大读取前缀重试）；无法解码的文件会标记「无法读取」并展示具体原因（如 PSD / HEIC / 文本文件 / 头部损坏）且自动取消勾选。选好文件夹后默认以**缩略图封面墙**展示，图片在滚动到附近时逐张懒加载；TIFF 与大尺寸 JPEG 的缩略图 / 预览由 WASM 流式或 DCT 缩放解码生成。右上角可在「缩略图 / 列表」之间切换，选择会随设置保存。
4. 勾选要处理的图片（默认全选，可单独取消，或用全选复选框一键全选/取消全选）。
5. 在左侧设定规则（顶部可保存 / 切换配方，见下）：
   - **尺寸规则**：短边 / 长边（默认短边 1920 px）、限定框（宽×高，留空表示不限制）、百分比、不缩放；「不放大」默认开启，小于目标的图保持原尺寸。
   - **格式与质量**：保持原格式 / JPEG / PNG / WebP；JPEG、WebP 使用质量滑块（1–100，默认 82）。透明图输出 JPEG 时按指定底色填充（默认白色）；PNG、WebP 保留透明通道。
   - **PNG 压缩**：输出 PNG 时可选「标准 / 快速 / 最小体积」，对应 WASM 侧 PNG 编码器的压缩档位（浏览器原生引擎不支持该档位，会忽略）。
   - **处理引擎**：`自动 · 原生优先`（默认）优先调用浏览器原生编解码（`createImageBitmap` + `OffscreenCanvas`），更快、更省内存；TIFF 或原生失败时自动回退到 WASM Lanczos3，结果里会标注「回退」。`精细 · Lanczos3` 强制全部走 Rust/WASM。
   - **输出位置**：同目录加后缀，或写入子文件夹（如 `resized/`）；可递归读取子文件夹并保持目录结构。文件名后缀可手改，也可点「自动」按当前规则生成。
6. 点击左下角「开始处理」（固定在设置栏底部，无需滚动寻找）。处理完成后会显示摘要；点击任意缩略图或列表行可在右侧检视窗预览输出效果，并查看原始/输出尺寸、格式、文件名与 **EXIF 元数据面板**（按相机与镜头 / 曝光与色彩 / 时间记录 / 图像信息 / GPS 位置分组，GPS 附带十进制度数；MakerNote 会跳过并提示）。
7. **大图预览（Lightbox）**：双击任意缩略图卡片或列表行，或点击右侧检视窗的预览框打开。支持滚轮缩放、拖动平移、双击切换 100% / 适应、`+` / `-` 缩放、`0` 适应、`1` 原始像素、`←` `→` 切换图片、`Esc` 关闭、单击图片以外的空白处关闭（单击图片本身不会退出）；处理完成后可在顶部切换「原图 / 输出结果」对比，底部可切换「勾选此图」或跳到 EXIF 信息。小图沿用全分辨率纹理 / `<img>`；大图（> 8 MP 且长边 > 2560 px）走「模糊缩略图占位 → 基础预览 → 按视口加载 1024 px 高清瓦片」流程，支持 WebGPU 多层渲染与 Canvas2D 回退，100% 细节优先命中持久化瓦片缓存；从 100% 缩回「适应」或基础预览已足够清晰时隐藏高清瓦片层并保留缓存。
8. **配方预设**：顶部「配方」下拉内置「标准 1920」「网页 WebP 1600」「缩略图 800」三套规则；点「保存…」可把当前设置另存为自定义配方（最多 40 个，保存在 `localStorage`），「删除」删除当前自定义配方。修改了配方中的任意参数后，保存按钮与「设置已自动保存」指示会提示「配方已修改」。
9. **本地缓存（IndexedDB）**：四类数据都持久化在本机，重新打开页面或再次选择同一文件夹时直接命中，不再重读文件头、不再重算缩略图或高清瓦片：
   - **图片信息**（`meta`）：扫描时探测到的格式、宽高、EXIF 方向、像素数（含「无法读取」的判定）。
   - **缩略图**（`thumbs`）：封面墙缩略图（WebP），由独立 Worker 生成。
   - **EXIF**（`exif`）：检视窗解析出的 EXIF 字段列表。
   - **高清瓦片与基础预览**（`tiles` / `tileIndex`）：大图灯箱的 1024 px JPEG/PNG 瓦片与最长边 2048 px 基础预览；按源文件戳（文件夹 / 路径 / 大小 / mtime）隔离，支持 TIFF 流式切瓦片、JPEG DCT 缩放切瓦片与原生画布回退。

   缓存键包含 `版本 | 文件夹 | 相对路径 | 文件大小 | 修改时间 | 尺寸/规格`，所以文件内容或位置变化会自动失效，不同文件夹里的同名同大小文件不会串图。左下角显示缓存占用、图片信息条数与高清瓦片数量，可一键清除全部本地缓存（当前画面保留）。
   - **自动清理**：以「容量预算 + LRU」为主——缩略图预算默认 200 MB（若浏览器配额较小则取其 5%，下限 32 MB），超出后按最近使用时间淘汰到预算的 80%；高清瓦片预算默认 2 GB，超出后淘汰到 80%，并在启动 / 缓存维护时清理超过 7 天未访问的瓦片与旧版本键；启动时在空闲阶段清理超过 90 天未访问的缩略图 / 信息 / EXIF 冷条目；`lastUsed` 刷新做了 24 小时节流以减少写入；首次选目录 / 导入时会请求 `navigator.storage.persist()` 降低被浏览器整体回收的概率。

### 导入导出模式（手机 / 平板 / 不支持目录写入的浏览器）

- 点击空状态底部的「或导入图片文件」，或在不支持 `showDirectoryPicker` 的浏览器里自动进入。
- 选择图片 → 扫描 → 设定规则 → 点击「开始处理并准备导出」（移动端底部栏为「开始」）。
- 处理结果保存在内存中，完成后摘要栏出现「下载 ZIP」与「分享」（支持 `navigator.share` 文件分享时显示）。ZIP 为无压缩打包（图片本身已压缩），文件名 UTF-8，重名自动追加序号。
- 导入模式不会写回任何目录，也不会改动原始文件。

### 界面布局

- **单屏工作台**：桌面宽屏（宽度 ≥ 981 px 且高度 ≥ 520 px）下整页不出现上下滚动条；顶部标题/配方区压缩为紧凑一行，左侧设置栏、中间文件区（缩略图墙或列表）、右侧检视窗各自在内部滚动，底部页脚始终可见。
- **响应式**：宽度 ≥ 1301 px 时三栏并排（设置 / 文件区 / 检视窗）；981–1300 px 时检视窗列折叠，可在 Lightbox 里点「EXIF 信息」以右侧抽屉打开检视窗；≤ 760 px 切换为移动布局——底部固定操作栏（设置 / 信息 / 导出 / 开始），设置与检视窗改为底部抽屉（带遮罩与「完成」按钮）。
- **缩略图封面墙**：选好文件夹后默认视图。每张卡片显示缩略图、勾选框、格式角标、序号、文件名、预计尺寸与文件大小；处理完成后卡片原地更新为完成状态和输出大小。缩略图由 `web/thumb-worker.js` 独立 Worker 池解码并按 EXIF 方向摆正、缩到最长边 240 px（高 DPR 为 360 px）后以 WebP Object URL 呈现；TIFF 与超大 JPEG 优先复用内嵌预览图（Photoshop 缩略图资源 / EXIF 缩略图 / 次级 IFD），否则回退浏览器原生编解码或共享主 WASM 模块流式解码。加载中的缩略图占位显示柔焦模糊色块与旋转加载圆圈，真实缩略图到达后由模糊到清晰淡入。
- **滚动策略**：窄窗口（< 981 px）或特别矮的窗口（< 520 px）回退为普通整页滚动，避免面板被压得不可用。

### 行为约定

- **保持原格式**：JPG → JPG，PNG → PNG，WebP → WebP；BMP / GIF / TIFF 没有简单的同格式编码路径，统一输出 PNG（保留透明与无损像素）。GIF 只处理第一帧。
- **元数据**：输出由原始像素重新编码，EXIF、GPS、XMP、ICC 等一律不写入；处理前先按 EXIF Orientation 摆正。**所以即使不缩放、不转格式，重新保存后文件也会变成“干净”的图。**
- **处理顺序与并行**：解码/编码由 Worker 池并行执行（桌面 2–4 个、移动端 / 导入模式 1–2 个），写入与命名按文件列表顺序串行提交，保证 `_1`、`_2` 序号和进度顺序确定；点「停止」后不再派发新图片，已在处理的图片完成后停止。
- **重名保护**：写入前检查目标是否已存在，存在则依次尝试 `名称_1.ext`、`名称_2.ext` …；原文件永不覆盖。若后缀为空且同格式同目录，也会自动落到 `_1`。
- **子文件夹模式**：递归扫描时会跳过根目录下与输出子文件夹同名的文件夹，避免把上次的输出再次处理。
- **安全限制**：TIFF 走流式条带/瓦片解码，不占用整图 RGBA 内存；大尺寸 JPEG 走 DCT 缩放解码（1/2、1/4、1/8），不会为缩略图 / 预览 / 瓦片解码整张 100–300 MP 原图。两者都按**输出**像素限制约 1 亿像素（100 MP），因此 1.2 亿像素 TIFF 或 1 亿+ 像素 JPEG 可正常缩略输出，同尺寸输出或超大不支持的 TIFF 变体会返回明确错误；其他格式仍保留 100 MP 输入解码上限。
- **浏览器支持**：目录写回模式仅支持实现了 File System Access 目录写入的 Chromium 桌面浏览器（Chrome / Edge / Opera；Brave 需开启 flag）。其他浏览器自动进入导入导出模式，页面顶部会显示提示。
- 设置与配方保存在浏览器 `localStorage` 中；文件夹句柄、图片信息缓存、缩略图缓存、EXIF 缓存、高清瓦片缓存与索引保存在 IndexedDB（`imgresizer-web`，v4：`handles` / `meta` / `thumbs` / `exif` / `kv` / `cacheIndex` / `tiles` / `tileIndex`）中。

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
  - **场景 1–3**：扫描/跳过隐藏文件与非图片、EXIF Orientation=6 的显示与输出、无权/损坏图片标记、同目录缩放、WebP 重编码、透明底填白/保留透明、子文件夹 + 递归 + 保持目录结构、跳过输出子目录、二次运行重名追加 `_1`、不缩放仅清理（BMP/GIF/TIFF → PNG）、后缀自动规则；缩略图 Worker 懒加载、方向校正、TIFF 缩略图；缩略图↔列表切换与持久化；1366×768 下整页不滚动。
  - **场景 4**：内置/自定义配方的应用、保存、脏标记与删除；EXIF 检视面板（分组字段、方向中文描述、GPS 十进制度数、收起/展开、无 EXIF 提示）；Lightbox（双击打开、真实鼠标单击图片不关闭、双击切换 100%/适应、拖动平移不误关、点击空白处关闭、缩放按钮、键盘切换、勾选切换、TIFF WASM 预览、Esc 关闭、原图/输出对比）；`wasm` 引擎强制走 WASM 与 `auto` 引擎原生优先（TIFF 走 WASM 流式管线）；PNG 压缩档位保存与输出。
  - **场景 5**：导入模式（不写回目录）导入 → 处理 → 结果 blob → 构建并下载 ZIP（`tests/out/e2e/s5-export.zip` 由 Pillow/zipfile 校验）→ Lightbox 输出对比。
  - **场景 6**：390×844 移动端布局（底部操作栏、设置/检视底部抽屉、遮罩与关闭、导入流程、导出按钮出现、Lightbox 适配视口且保持方向比例、无横向溢出）。
  - **场景 7**：1100 px 中等宽度（检视窗列折叠时由 Lightbox 的「EXIF 信息」打开右侧抽屉）。
  - **场景 8**：本地缓存——首次扫描写入图片信息与缩略图；刷新后重开同一文件夹图片信息/缩略图全部命中（`inspectMisses === 0`、`thumbMisses === 0`），损坏文件与自动勾选状态从缓存还原；不同文件夹中同名同大小同时间的文件互不串图；同目录同大小但 `lastModified` 变化时重新检测并刷新缩略图；启动维护清理旧版本键与 100 天未访问条目并保留活跃条目；缩小预算触发 LRU 淘汰缩略图（不影响图片信息缓存）；「清除缓存」清空缩略图、信息、EXIF 与瓦片缓存。
  - **场景 9**：处理中途「停止」——在途图片完成后停止、其余跳过、摘要显示「已停止」、界面恢复可再次开始；再次运行处理完剩余图片且首轮产物保留（重名追加 `_1`）。
  - **场景 10**：渐进式读取超长 JPEG 文件头（>256 KB 自动扩大前缀重试并成功解析）；PSD / HEIC / SVG / 文本伪装成 JPG 时返回结构化错误并在卡片与列表展示具体原因；缓存中不保留 `retry` 标记。
  - **场景 11**：TIFF 内嵌 Photoshop 缩略图快速路径（验证像素来自内嵌预览而非主图）并按方向摆正；EXIF 文件信息分组沿用统一行布局与字号。
  - **场景 12**：缩略图占位模糊背景与旋转加载圆圈、缩略图模糊到清晰揭示；大图灯箱打开时的模糊缩略图占位与基础加载圆圈；高清瓦片加载旋转提示；6000×4000 JPEG 走视口分带（`tile-band`）只生成可见附近瓦片行并持久化，Canvas2D 回退绘制并校验中心像素；从 100% 切回「适应」时隐藏高清瓦片层但保留内存缓存，再放大不重建；关闭重开后基础预览与已缓存瓦片行命中缓存不重建；3200×2600 PNG 走 Worker 原生画布切图并保留 alpha PNG 瓦片；108 MP JPEG 处理自动走 WASM DCT 缩放路径；瓦片缓存维护清理旧版本/过期键，「清除缓存」清空 `thumbs` / `meta` / `tiles` / `tileIndex` 与统计。
  - **场景 13**：大 TIFF 视口分带瓦片——120 MP 竖向 TIFF 首次 100% 只通过 `tiles_range` 生成视口附近的瓦片行（不触发全量 133 块 bundle 构建），拖动后按需加载新行带并显示加载状态，关闭后清理缓存。
  - **设置持久化**：旧版/非法 `view` 值回退为缩略图视图。
- `scripts/test-core.mjs` 另外覆盖 `exif` 导出（字段、GPS 十进制度数、无 EXIF 与垃圾输入）、`pngCompression`（default/fast/best 与非法值）、TIFF 全 8 种方向/16 位/CMYK（含 ICC 色彩管理）/GrayA/YCbCr/平铺/预测器/回退路径、TIFF/JPEG 内嵌缩略图提取、>100 MP TIFF 流式缩放、108 MP JPEG DCT 缩放解码与颜色校验、`tiles` 导出（JPEG/TIFF 瓦片束、超大 JPEG 1/2 缩放元数据、Baseline CMYK/Adobe YCCK JPEG 解码与瓦片、非支持格式结构化错误）以及输出上限错误。

> 说明：系统原生的 `showDirectoryPicker()` 对话框无法在无头自动化中点击，因此脚本用同接口的模拟句柄验证页面逻辑；真实目录选择需要人在 Chrome/Edge 里点一次。无头 Chrome 中的 `<a download>` 下载不会落盘，ZIP 内容通过页面内同一 `buildZipBlob()` 生成后由 Node 写出并用 Python `zipfile` 校验。

## 目录结构

```
Cargo.toml / .cargo/config.toml   Rust crate 与 wasm SIMD 编译选项
src/lib.rs                        WASM 核心：ABI（alloc/dealloc/inspect/exif/process）+ 结构化错误/探测/解码/EXIF 摆正/缩放/编码
src/tiff_stream.rs                TIFF 流式条带/瓦片解码、流式重采样与 1024px 瓦片带输出
src/jpeg_scaled.rs                JPEG DCT 缩放解码（1/2、1/4、1/8）、大图缩放与瓦片构建
src/tile_bundle.rs                高清瓦片束（独立 JPEG/PNG 瓦片 + JSON 元数据）
src/embedded_thumb.rs             JPEG/TIFF 内嵌预览图与 Photoshop 缩略图提取
web/index.html                    页面骨架、内联占位符、Lightbox、移动底栏与抽屉
web/style.css                     视觉样式（editorial darkroom / print ledger）+ 响应式与移动抽屉
web/app.js                        UI 状态、File System Access、导入导出、Worker 池、预设、EXIF、Lightbox、ZIP
web/worker.js                     Web Worker：持有 WASM，原生引擎（createImageBitmap/OffscreenCanvas）与 WASM 回退
web/thumb-worker.js               缩略图 / 预览 / 解码 / 瓦片 Worker：离屏解码、缩放、编码与原生切瓦片回退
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
tests/synthetic-fixtures.mjs      纯 Node 合成 TIFF / 超长头部 JPEG 测试数据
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

- **WASM 核心**：Rust 直接导出 C ABI（`alloc` / `dealloc` / `inspect` / `exif` / `process` / `tiles` / `thumbnail` / `photoshop_thumbnail` / `result_ptr` / `result_len`），没有 wasm-bindgen / wasm-pack，产物更小、构建链更短。
  - 解码：`image` 0.25（jpeg / png / webp / bmp / gif / tiff）；TIFF 优先走 `tiff` 0.11 流式条带/瓦片解码（8/16 位无符号，Gray/GrayA/RGB/RGBA/CMYK/CMYKA/YCbCr/Multiband），并直接流式切出 1024 px 瓦片；JPEG 优先走 `jpeg-decoder` 的 DCT 缩放解码（按目标尺寸选择 1/8、1/4、1/2 或全尺寸），支持 100 MP+ 原图缩略输出。CMYK TIFF/JPEG 与带 ICC 的 RGB JPEG/TIFF 通过 `moxcms` 转为 sRGB（无 ICC 时 CMYK 退回公式换算）。内嵌缩略图可从 EXIF / 次级 IFD / Photoshop 资源中提取；小尺寸不支持的 TIFF 变体回退旧 `image` 管线，超大不支持变体返回结构化错误。
  - EXIF 方向：`kamadak-exif` / TIFF Orientation 读取 1–8 后对图像做翻转/旋转；随后统一为 RGB8 或 RGBA8。
  - 缩放：`fast_image_resize` 6（Lanczos3，带 alpha 感知），开启 `+simd128`；TIFF 流式路径使用预乘 alpha 的 f32 可分离 area（缩小）/双线性（放大）重采样，逐行输出到 8 位目标缓冲区。流式重采样预计算缩小权重（不再逐像素 f64 除法）、RGBA 降采样走批量展开循环、满分辨率瓦片路径跳过中间行拷贝、8 位 Gray/RGB/RGBA 转换快速路径；120 MP TIFF 基础预览（约 3.1s → 1.2s）与瓦片生成（约 7.8s → 3.6s）明显提速。
  - 编码：JPEG 使用 `libjpeg-turbo-rs`（WASM SIMD128，4:2:0，失败回退 `image` 编码器；透明图先按底色混合），瓦片 JPEG 同样走它，24 MP JPEG 瓦片束编码约 0.55s；PNG（无损，保留 alpha，支持 default/fast/best 三档压缩）；**WebP 有损编码**由核心返回 RGBA 原始像素，Worker 用 `OffscreenCanvas.convertToBlob({type:'image/webp', quality})` 完成。
  - EXIF 导出：`exif` 导出把标准 EXIF 字段格式化为 `{id, tag, ifd, value}` 列表（跳过 MakerNote，长值截断），并补充 GPS 十进制度数字段（id 90001/90002）；结果协议同上。
  - 结果协议：`[meta_len u32 LE][payload_len u32 LE][meta JSON][payload]`。
  - 其他格式单张超过 100 MP 时在解码前拒绝；TIFF / JPEG 走流式或 DCT 缩放路径，按输出像素限制 100 MP（可缩超大图，108 MP JPEG 输出 800×600 约百毫秒级）；错误带 `errorCode` / `errorArgs` 供界面本地化。WASM 若发生 trap，Worker 会自动重新实例化，后续图片继续处理。
- **Worker**：
  - `web/worker.js` 从内联 `<script id="worker-src" type="text/plain">` 经 Blob URL 创建，不产生网络请求；`file://` 下同样可用。每个 Worker 持有独立 WASM 实例，同时支持 `native` 请求：用 `createImageBitmap(file, {imageOrientation:'from-image', resizeWidth, resizeHeight})` + `OffscreenCanvas` 直接完成 jpeg/png/webp/bmp/gif → jpeg/png/webp，失败时在同一 Worker 内回退 WASM 并在 `meta.fallback` 记录原因。
  - `web/thumb-worker.js` 同样由内联脚本创建，负责四种请求：`thumb`（缩略图 WebP/PNG）、`preview`（检视窗 / 灯箱基础预览）、`decode`（只解码并把 `ImageBitmap` 转移给页面，供 WebGPU 灯箱上传纹理）、`tiles`（生成 1024 px 瓦片束；JPEG/TIFF 走共享 WASM，其他格式优先原生 `OffscreenCanvas` 切图并保留 alpha PNG 瓦片）。优先原生编解码，TIFF、超大 JPEG 或原生失败时使用共享 WASM 模块流式 / DCT 处理。
  - 任务队列按优先级调度（`decode` / `preview` > 缩略图 > 瓦片构建），瓦片构建由主线程串行链保证同一时刻只跑一个大解码任务，切换图片 / 关闭灯箱时按 tag 取消排队任务并终止在跑瓦片任务的 Worker；`bench` 记录处理各阶段耗时（`window.__imgresizer.bench` 可供诊断）。
  - 内存治理：按任务真实内存成本判断是否串行——progressive JPEG 系数缓冲随全图像素增长，大 progressive 图片与超大文件 / 非 JPEG 大图在 Worker 池内全局串行，而常见 24–50 MP Baseline JPEG 的缩略图 / 基础预览保持并行（Baseline 缩略图仅约 4–11 MB WASM 内存），不拖慢浏览速度；Worker 仅在 WASM 线性内存高水位 ≥ 96 MB 时自动销毁重建（释放切瓦片 / 大解码的峰值内存，普通缩略图不反复重建）；低内存设备（`navigator.deviceMemory <= 4`）自动缩小处理 / 缩略图 Worker 池；瓦片解码像素上限降到 64 MP，瓦片响应避免重复拷贝 bundle payload。`inspect` 额外探测 JPEG `progressive` 标志且无需重解码。
  - WASM 只在启动时解码 base64 并 `WebAssembly.compile()` 一次，编译后的 `Module` 通过结构化克隆分享给各 Worker；Worker 按需懒启动（初始 1 个，处理时扩到目标池大小），`readResult()` 返回线性内存视图而非再拷贝整块 payload。
- **预览与缩略图**：检视窗预览与封面墙缩略图都走 `thumb-worker.js` Worker 池；预览请求插队优先，桌面并发上限 4、移动 / 导入模式 1，封面墙用 `IntersectionObserver` 懒加载。检视窗预览只在影响预览的设置（模式、尺寸、格式、底色、不缩放）变化时才重新生成，拖动质量滑块不再重解码。加载动作均有旋转圆圈提示（缩略图占位、检视窗预览、进度面板、灯箱基础 / 高清加载）；缩略图占位使用柔焦模糊色块，缩略图到达后应用 blur→sharp 揭示动画；灯箱大图加载前先用已缓存的缩略图做模糊占位（WebGPU 路径会先在 OffscreenCanvas 上模糊生成占位纹理，Canvas2D 路径用 `ctx.filter` 模糊绘制），并且基础加载圆圈会一直保留到基础预览真正就绪，不会被缩略图占位阶段提前隐藏。
- **检测图片信息**：扫描时先按文件魔数（含 BigTIFF、ISO BMFF/HEIC/AVIF、PSD、PDF、压缩包、SVG/文本等）快速分类；一次只读事务批量读取全部 `meta` 缓存键，未命中的探测结果攒批（每 48 条）用读写事务写入；长文件头的 JPEG 从 256 KB 起按前缀翻倍重试（最多 32 MB 或文件尾），只缓存最终结果；每张图完成只把结果入队，`requestAnimationFrame` 每帧最多更新一次卡片、统计和进度；热路径不再调用 `getBoundingClientRect()`（由 `IntersectionObserver` 判断可见性）；目录遍历的 `getFile()` 有 8 路并发；排序复用一个 `Intl.Collator`。
- **本地缓存**：IndexedDB `imgresizer-web`（v4）中 `meta`（扫描探测结果，键 `i2|文件夹|路径|大小|mtime`）、`thumbs`（缩略图 Blob，键 `t3|文件夹|路径|大小|mtime|side`）、`exif`（解析结果，键 `x2|文件夹|路径|大小|mtime|宽x高`）、`tiles`（高清瓦片与基础预览 Blob，键 `tile|h1|文件夹|路径|大小|mtime|base|WxH`、`...|meta`、`...|t|tx_ty`）与轻量索引 `cacheIndex` / `tileIndex`（`key → {bytes,kind,lastUsed}`）；启动时 `runCacheMaintenance()` 不再把全部缩略图 Blob 读进内存，而是用键游标清理无索引残留，再按 90 天未访问 / 200 MB 或配额 5% 的预算做 LRU 淘汰（超限后回收到 80%），瓦片按 7 天未访问 / 2 GB 预算清理旧版本与冷条目；`lastUsed` 仅在超过 24 小时时回写；文件修改时间进入缓存键，文件变化自动 miss。升级到 v4 时保留既有缩略图/信息/EXIF 数据并新增瓦片存储。`tests/mock-fs.js` 为模拟文件提供固定 `lastModified`（也可按文件指定），以便测试缓存命中与失效。
- **Lightbox**：支持 WebGPU 与 Canvas2D / `<img>` 回退。小图（≤ 8 MP 或长边 ≤ 2560 px）沿用「缓存 → 缩略图 → 最长边约 2048 预览 → 全分辨率纹理」渐进替换，保留既有行为；大图使用基础预览（最长边 ≤ 2048，持久化到 `tiles` 的 `base|WxH`）+ 持久化 1024 px 瓦片环：按视口 + 1 圈外扩 + 拖动方向预取、中心优先加载、最多 2 个纹理上传 / 帧、160 ms 瓦片淡入，视口/缩放变化节流重算；JPEG 超大图瓦片记录 `dec_w/dec_h` 与 `src_w/src_h`，按比例映射到原图坐标。`lightboxTileLayerStrength()` 在基础预览已像素足够清晰、处于 fit 视图或整图大部分可见时返回 0，隐藏高清瓦片层但保留内存 / 持久化缓存，并随倍率在 1.02–1.15 之间平滑淡入；高清瓦片构建或可见视口瓦片未覆盖时显示旋转加载提示，外圈预取不拖住提示。JPEG 与 TIFF 都走独立的 tile 会话 Worker，按视口瓦片行分批生成并持久化（不再一次性生成整张图的所有瓦片）：JPEG 在 `tiles_decode_session` 中按 DCT 缩放上限一次解码并常驻 WASM 内存（Baseline / Progressive / CMYK 同一路径），`tiles_range` 只编码请求的行带；TIFF 输入文件在 WASM 常驻一份，`tiles_range` 只解码覆盖该行带的 TIFF strips；首次只生成视口附近几行瓦片并立即显示，拖动到新区域会优先请求新视口的行带（旧外圈队列自动让位），关闭/切图立刻终止会话释放内存。WebGPU 着色器支持动态 uniform 多层绘制（基础纹理 + 瓦片层，统一 LRU 预算约 192 MB，低内存设备 128 MB）；WebGPU 不可用时用 `#lbCanvas` 2D 上下文绘制基础图与瓦片环（Canvas 位图 LRU 128 MB）；GPU 设备中途丢失则回退 `<img>` / 高分辨率预览。缩放/平移统一为「目标值 + 指数平滑」单 rAF 循环（τ≈85/210 ms），拖动 1:1 跟手并带惯性，尊重 `prefers-reduced-motion`；指针移动超过 4px 才确认为拖拽，单击图片不误关，点击空白或 `Esc` 关闭；原图/输出对比在目录模式回读已写入的文件句柄，在导入模式直接使用内存 Blob。
- **页面流畅性**：灯箱打开时隐藏 `.grain` 全屏混合层并移除 `backdrop-filter: blur`；扫描 DOM 更新合批；缩略图卡片与表格行使用 `content-visibility: auto`；大目录封面墙分批追加渲染；`commitSettings()` 只在配方真正变化时重绘预览；处理开始只 patch 状态而不重建整墙。
- **内存与 ZIP**：处理管线加入在途像素预算（约 64 MP，按**输出**像素计，避免 36 MP 原图被误判为超大而串行），另对大图源文件做串行 + Worker 回收以释放长驻 WASM 内存高水位，预算用 `try/finally` 保证任何异常都释放，主提交循环也有异常兜底，不会留下永久 `processing`；等待唤醒改为广播。Rust 侧用 `into_rgba8()` 消费式取像素、Worker 直接读 WASM 内存视图；ZIP 由多个 `Blob` 分片拼装（含各文件 Blob），不再一次性申请整批连续数组；瓦片持久化直接基于 payload 子视图构造 Blob，避免每块二次切片。
- **已知边界**：不支持 HEIC / AVIF / PSD / SVG / PDF / 压缩包 / 动画 WebP / GIF 多帧（这些文件会标记「无法读取」并说明原因）；输出目录必须是用户有写权限的位置；超大目录（数千张）会在第一次扫描时逐张读取 256 KB 文件头（超长文件头自动扩大）用于探测宽高与 EXIF 方向，EXIF 面板读取文件前 1 MB；WebGPU 仅在安全上下文可用，无适配器时大图自动回退 Canvas2D 瓦片渲染；超大 JPEG（> 85 MP）瓦片按 1/2 DCT 缩放解码，100% 查看时细节为原图的 1/2 分辨率。
