# ImgResizer Web — 本地图片压印台

在浏览器里批量缩放图片、转换格式、清理元数据的本地工具。
选中图片文件夹后设定规则即可处理并写回原目录或子文件夹，全程在本机完成，不上传，也不覆盖原图。

- **离线单文件**：`dist/ImgResizer.html`，双击即可在桌面版 Chrome / Edge 使用
- **支持格式**：JPG / PNG / WebP / BMP / GIF / TIFF
- **自动摆正与清理**：按 EXIF 方向旋转，输出文件剥离 EXIF / GPS 等元数据
- **保留透明**：PNG / WebP 保留透明通道；输出 JPEG 时可按底色填充
- **多语言**：简体中文 / English / Español，自动跟随浏览器语言，也可在右上角手动切换

![ImgResizer Web 界面](docs/screenshot.png)

## 使用方法

### 桌面文件夹模式

1. 用桌面版 Chrome 或 Edge 打开 `dist/ImgResizer.html`。
2. 点击「选择图片文件夹」，选择目录并允许浏览器查看 / 编辑文件。
3. 在左侧设置规则：
   - 尺寸：短边 / 长边 / 限定框 / 百分比 / 不缩放，默认不放大
   - 格式：保持原格式 / JPEG / PNG / WebP，可调质量与 PNG 压缩档位
   - 引擎：自动优先用浏览器原生编解码，或强制使用 WASM 精细缩放
   - 输出：同目录加后缀，或写入子文件夹；支持递归并保持目录结构
4. 勾选要处理的图片，点击「开始处理」。完成后可按列表或缩略图查看结果，在右侧检视窗查看输出预览与 EXIF 信息。
5. 双击图片打开大图预览：支持滚轮缩放、拖动平移、双击切换 100% / 适应、方向键切换图片、原图 / 输出结果对比，`Esc` 或点击空白处关闭。

首次打开同一文件夹时会命中本地缓存，再次浏览和预览更快；左下角可查看缓存占用并一键清除。

### 导入导出模式

适用于手机、平板或不支持目录写入的浏览器：

1. 选择「导入图片文件」并挑选图片。
2. 设定规则并点击「开始处理并准备导出」。
3. 完成后下载 ZIP 或通过系统分享面板发送；不会改动原始文件。


## 构建与部署

```bash
# 本地开发构建（有 Rust / wasm32 target 时）
node scripts/build.mjs

# 强制从 Rust 重新编译 WASM
BUILD_WASM=1 node scripts/build.mjs

# 配置正式域名（用于 canonical / og:url / sitemap）
SITE_URL=https://your-domain.example node scripts/build.mjs
```

部署到 Cloudflare Workers 时，在构建环境变量中设置 `SITE_URL` 为你的正式域名，例如 `https://img.ihtom.com`。
如果不设置，会使用占位域名 `https://imgresizer.example.com`，这是为了避免 fork 项目继承别人的域名。

## 行为说明

- **保持原格式**：JPG → JPG，PNG → PNG，WebP → WebP；BMP / GIF / TIFF 默认输出 PNG。
- **重名保护**：目标文件已存在时自动追加 `_1`、`_2` …，原文件永不覆盖。
- **元数据**：输出由像素重新编码，不保留 EXIF / GPS / XMP / ICC 等信息。
- **浏览器支持**：目录写回需要支持 File System Access 的桌面版 Chromium 浏览器（Chrome / Edge / Opera）；其他浏览器会自动进入导入导出模式。
