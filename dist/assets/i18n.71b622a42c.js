/* ImgResizer Web — minimal offline i18n runtime.
 * Source strings are Simplified Chinese. Supported output: en / es / zh-CN.
 * Everything is inlined into the single-file build; no network requests. */
(() => {
  "use strict";

  // [English, Español]
  const D = {
    "ImgResizer — 本地批量压缩图片、改尺寸、转 WebP、去 EXIF": ["ImgResizer — Free Bulk Image Resizer, Compressor & EXIF Remover", "ImgResizer — Redimensionar y comprimir imágenes por lotes (local)"],
    "本地图片压印台": ["Local Image Press", "Prensa local de imágenes"],
    "本地处理 · 0 上传": ["Local processing · 0 uploads", "Proceso local · 0 subidas"],
    "把大图，压到": ["Resize large photos to ", "Redimensiona fotos grandes a "],
    "刚好": ["just right", "el tamaño justo"],
    "的尺寸。": [" the right size.", " ni más ni menos."],
    "选中一个文件夹，全选，设定规则，剩下的交给浏览器。图片不会离开这台电脑。": ["Pick a folder, select all, set the recipe, and let the browser do the rest. Images never leave this computer.", "Elige una carpeta, selecciona todo, ajusta la receta y deja que el navegador haga el resto. Las imágenes nunca salen de este equipo."],
    "当前处理规则": ["Current recipe", "Receta actual"],
    "当前配方": ["Current recipe", "Receta actual"],
    "短边 1920 px": ["Short edge 1920 px", "Lado corto 1920 px"],
    "保持原格式 · 质量 82 · 同目录 _1920": ["Keep format · Quality 82 · Same folder _1920", "Mantener formato · Calidad 82 · Misma carpeta _1920"],
    "当前浏览器不支持目录写入。": ["This browser does not support directory write-back.", "Este navegador no admite escritura en carpetas."],
    "已切换为“导入 → 处理 → 导出”模式：从相册或文件选择图片，导出为 ZIP 下载或分享，不写回原目录。": ["Switched to Import → Process → Export mode: pick images from your files, download or share a ZIP; originals are not modified.", "Se cambió al modo Importar → Procesar → Exportar: elige imágenes, descarga o comparte un ZIP; los originales no se modifican."],
    "当前为导入模式。": ["Import mode is active.", "El modo de importación está activo."],
    "从相册或文件选择图片，导出为 ZIP 下载或分享，不写回原目录。": ["Pick images from your files, download or share a ZIP; originals are not modified.", "Elige imágenes, descarga o comparte un ZIP; los originales no se modifican."],
    "处理设置": ["Processing settings", "Ajustes de procesamiento"],
    "处理规则": ["Processing rules", "Reglas de procesamiento"],
    "RECIPE / 04 STEPS": ["RECIPE / 04 STEPS", "RECETA / 04 PASOS"],
    "完成": ["Done", "Listo"],
    "配方": ["Recipe", "Receta"],
    "选择配方": ["Choose recipe", "Elegir receta"],
    "将当前设置另存为配方": ["Save current settings as a recipe", "Guardar ajustes actuales como receta"],
    "保存…": ["Save…", "Guardar…"],
    "删除当前自定义配方": ["Delete current custom recipe", "Eliminar receta personalizada actual"],
    "删除": ["Delete", "Eliminar"],
    "配方名称（最多 24 字）": ["Recipe name (max 24 chars)", "Nombre de receta (máx. 24 caracteres)"],
    "新配方名称": ["New recipe name", "Nombre de la nueva receta"],
    "保存": ["Save", "Guardar"],
    "取消": ["Cancel", "Cancelar"],
    "设置已自动保存": ["Settings saved automatically", "Ajustes guardados automáticamente"],
    "尺寸规则": ["Size rule", "Regla de tamaño"],
    "缩放模式": ["Resize mode", "Modo de redimensionamiento"],
    "短边": ["Short edge", "Lado corto"],
    "长边": ["Long edge", "Lado largo"],
    "限定框": ["Fit within", "Recuadro"],
    "百分比": ["Percentage", "Porcentaje"],
    "不缩放": ["No resize", "Sin escalar"],
    "短边目标": ["Short edge target", "Objetivo lado corto"],
    "长边目标": ["Long edge target", "Objetivo lado largo"],
    "常用像素": ["Common pixel sizes", "Tamaños habituales"],
    "宽度": ["Width", "Ancho"],
    "高度": ["Height", "Alto"],
    "打开大图预览": ["Open large preview", "Abrir vista grande"],
    "限定在框内（留空 = 不限制）": ["Fit inside box (blank = unlimited)", "Ajustar dentro del recuadro (vacío = sin límite)"],
    "宽": ["Width", "Ancho"],
    "高": ["Height", "Alto"],
    "缩放比例": ["Scale percentage", "Porcentaje de escala"],
    "常用比例": ["Common ratios", "Proporciones habituales"],
    "不改像素尺寸，只转换格式并剥离 EXIF 等元数据。": ["Keeps pixel dimensions; only converts format and strips EXIF/metadata.", "Mantiene las dimensiones; solo convierte el formato y elimina EXIF/metadatos."],
    "不放大": ["No upscaling", "Sin ampliación"],
    "小于目标时保持原尺寸": ["Keep original size when smaller than target", "Mantener tamaño original si es menor al objetivo"],
    "样例 4:3": ["Sample 4:3", "Ejemplo 4:3"],
    "格式与质量": ["Format & quality", "Formato y calidad"],
    "输出格式": ["Output format", "Formato de salida"],
    "保持": ["Keep", "Mantener"],
    "原格式": ["Original format", "Formato original"],
    "有损 · 通用": ["Lossy · Universal", "Con pérdida · Universal"],
    "无损 · 透明": ["Lossless · Alpha", "Sin pérdida · Transparencia"],
    "有损 · 更小": ["Lossy · Smaller", "Con pérdida · Más pequeño"],
    "编码质量": ["Encoding quality", "Calidad de codificación"],
    "更小体积": ["Smaller file", "Archivo más pequeño"],
    "更高画质": ["Better quality", "Mejor calidad"],
    "JPEG / WebP 使用此质量；PNG 始终无损。": ["Used for JPEG / WebP; PNG is always lossless.", "Se usa para JPEG / WebP; PNG siempre es sin pérdida."],
    "PNG 为无损格式，编码质量不生效。": ["PNG is lossless; quality has no effect.", "PNG es sin pérdida; la calidad no aplica."],
    "保持原格式：JPEG / WebP 使用此质量；PNG 无损。": ["Keep format: quality applies to JPEG / WebP; PNG is lossless.", "Mantener formato: la calidad aplica a JPEG / WebP; PNG es sin pérdida."],
    "{fmt} 使用此质量；PNG 始终无损。": ["Used for {fmt}; PNG is always lossless.", "Se usa para {fmt}; PNG siempre es sin pérdida."],
    "PNG 压缩": ["PNG compression", "Compresión PNG"],
    "PNG 压缩档位": ["PNG compression level", "Nivel de compresión PNG"],
    "标准（均衡）": ["Default (balanced)", "Predeterminado (equilibrado)"],
    "快速（编码更快，体积略大）": ["Fast (quicker, slightly larger)", "Rápido (más rápido, algo más grande)"],
    "最小体积（编码较慢）": ["Smallest (slower)", "Mínimo tamaño (más lento)"],
    "透明区域填底": ["Flatten transparency", "Rellenar transparencia"],
    "仅在输出 JPEG 时生效": ["Only applies to JPEG output", "Solo aplica a salida JPEG"],
    "处理引擎": ["Processing engine", "Motor de procesamiento"],
    "原生优先 · 失败回退 WASM": ["Native first · WASM fallback", "Nativo primero · respaldo WASM"],
    "自动 · 原生优先": ["Auto · Native first", "Auto · Nativo primero"],
    "精细 · Lanczos3": ["Fine · Lanczos3", "Preciso · Lanczos3"],
    "自动模式优先调用浏览器原生编解码（更快、更省内存），TIFF 或原生失败时自动回退到 WASM Lanczos3。": ["Auto uses native browser codecs first (faster and lighter); TIFF or native failures fall back to WASM Lanczos3.", "Auto usa primero los códecs nativos (más rápido y ligero); TIFF o fallos nativos recurren a WASM Lanczos3."],
    "WASM Lanczos3 · 精细缩放": ["WASM Lanczos3 · Fine scaling", "WASM Lanczos3 · Escalado preciso"],
    "全部使用 Rust/WASM 精细缩放（Lanczos3），速度较慢但输出最稳定，不依赖浏览器原生编解码。": ["Always uses Rust/WASM Lanczos3: slower but consistent and independent of native codecs.", "Siempre usa Rust/WASM Lanczos3: más lento pero estable e independiente de códecs nativos."],
    "输出位置": ["Output location", "Ubicación de salida"],
    "同目录": ["Same folder", "Misma carpeta"],
    "原图旁边，加后缀": ["Next to originals, with suffix", "Junto a los originales, con sufijo"],
    "子文件夹": ["Subfolder", "Subcarpeta"],
    "集中收纳，不弄乱原图": ["Kept together, originals untouched", "Agrupadas, originales intactos"],
    "子文件夹名": ["Subfolder name", "Nombre de subcarpeta"],
    "文件名后缀": ["Filename suffix", "Sufijo del archivo"],
    "按当前规则自动生成后缀": ["Generate suffix from current rule", "Generar sufijo según la regla actual"],
    "自动": ["Auto", "Auto"],
    "包含子文件夹": ["Include subfolders", "Incluir subcarpetas"],
    "递归读取，并保持目录结构": ["Read recursively and keep folder structure", "Lectura recursiva y conservar estructura"],
    "重名自动追加": ["Duplicates get", "Los duplicados reciben"],
    "，绝不覆盖已有文件。": [" appended; existing files are never overwritten.", " ; los archivos existentes nunca se sobrescriben."],
    "开始处理": ["Start processing", "Iniciar procesamiento"],
    "{n} 张": ["{n} images", "{n} imágenes"],
    "停止处理": ["Stop processing", "Detener procesamiento"],
    "选择文件夹后开始": ["Choose a folder to start", "Elige una carpeta para comenzar"],
    "恢复默认": ["Reset defaults", "Restablecer valores"],
    "缩略图缓存：0 B": ["Thumbnail cache: 0 B", "Caché de miniaturas: 0 B"],
    "清除缓存": ["Clear cache", "Limpiar caché"],
    "图片列表": ["Image list", "Lista de imágenes"],
    "当前文件夹": ["Current folder", "Carpeta actual"],
    "尚未选择": ["None selected", "Sin seleccionar"],
    "图片": ["Images", "Imágenes"],
    "已选": ["Selected", "Seleccionadas"],
    "已选原图": ["Selected originals", "Originales seleccionados"],
    "显示方式": ["View mode", "Modo de vista"],
    "缩略图（封面墙）": ["Thumbnails (contact sheet)", "Miniaturas (hoja de contactos)"],
    "缩略图": ["Thumbnails", "Miniaturas"],
    "列表（账本视图）": ["List (ledger view)", "Lista (vista de registro)"],
    "列表": ["List", "Lista"],
    "重新扫描": ["Rescan", "Volver a escanear"],
    "更换文件夹": ["Change folder", "Cambiar carpeta"],
    "下载 ZIP": ["Download ZIP", "Descargar ZIP"],
    "分享": ["Share", "Compartir"],
    "关闭摘要": ["Close summary", "Cerrar resumen"],
    "准备中…": ["Preparing…", "Preparando…"],
    "正在停止…": ["Stopping…", "Deteniendo…"],
    "停止": ["Stop", "Detener"],
    "全选": ["Select all", "Seleccionar todo"],
    "文件": ["File", "Archivo"],
    "原始尺寸": ["Original size", "Tamaño original"],
    "输出尺寸": ["Output size", "Tamaño de salida"],
    "体积": ["Size", "Tamaño"],
    "状态": ["Status", "Estado"],
    "先把一个文件夹": ["Put a folder", "Coloca una carpeta"],
    "放到台面上。": ["on the table.", "sobre la mesa."],
    "挑选图片，": ["Pick images,", "Elige imágenes,"],
    "处理后带走。": ["process, take away.", "procesa y llévate."],
    "选择图片所在的目录。我们只读取其中的图片，处理结果写回同目录或子文件夹——全程在本机浏览器内完成。": ["Choose the folder containing your images. We only read pictures and write results to the same folder or a subfolder — all inside your browser.", "Elige la carpeta con tus imágenes. Solo leemos fotos y escribimos resultados en la misma carpeta o una subcarpeta, todo en tu navegador."],
    "从相册或文件选择图片，全选、设定规则，处理完成后导出 ZIP 或直接分享。原始文件不会被改动。": ["Pick images from your files, select all, set the recipe, then download or share a ZIP. Originals are not modified.", "Elige imágenes, selecciona todo, ajusta la receta y descarga o comparte un ZIP. Los originales no se modifican."],
    "选择图片文件夹": ["Choose image folder", "Elegir carpeta de imágenes"],
    "继续上次文件夹：": ["Resume last folder:", "Reanudar última carpeta:"],
    "或导入图片文件（手机 / 平板模式，不写回原目录）": ["Or import image files (mobile / tablet mode, no write-back)", "O importar archivos de imagen (modo móvil/tablet, sin escritura)"],
    "选择图片导入": ["Choose images to import", "Elegir imágenes para importar"],
    "适合手机、平板与无法写入目录的浏览器：导入 → 处理 → 导出 ZIP 或分享，不改动原文件。": ["For phones, tablets and browsers without folder write: import → process → export ZIP or share, originals unchanged.", "Para móviles, tablets y navegadores sin escritura: importar → procesar → exportar ZIP o compartir, originales intactos."],
    "改用桌面文件夹模式（写回原目录）": ["Switch to desktop folder mode (write back)", "Cambiar a modo carpeta de escritorio (escribir resultados)"],
    "需要桌面版 Chrome / Edge（支持目录读写）": ["Requires desktop Chrome / Edge (folder read/write)", "Requiere Chrome / Edge de escritorio (lectura/escritura de carpetas)"],
    "图片只在本机处理，不会上传；缩略图、预览、图片信息、EXIF 与高清瓦片缓存保存在浏览器本地，可随时清除": ["Images are processed locally and never uploaded; thumbnails, previews, image info, EXIF and HD tile caches stay in your browser and can be cleared anytime", "Las imágenes se procesan localmente y nunca se suben; las cachés de miniaturas, vistas previas, información, EXIF y teselas HD quedan en tu navegador y pueden borrarse cuando quieras"],
    "支持 JPG · PNG · WebP · BMP · GIF · TIFF": ["Supports JPG · PNG · WebP · BMP · GIF · TIFF", "Admite JPG · PNG · WebP · BMP · GIF · TIFF"],
    "适合手机 / 平板 / 无法写入目录的浏览器": ["For phones / tablets / browsers without folder write", "Para móviles / tablets / navegadores sin escritura"],
    "可导出 ZIP，或通过系统分享面板发送": ["Export a ZIP or send via the system share sheet", "Exporta un ZIP o envíalo mediante compartir del sistema"],
    "预览与 EXIF": ["Preview & EXIF", "Vista previa y EXIF"],
    "检视窗": ["Inspector", "Inspector"],
    "点选任意文件": ["Select any image", "Selecciona cualquier imagen"],
    "点选任意文件<br>在这里查看样张": ["Select any image<br>to see a preview here", "Selecciona cualquier imagen<br>para ver una vista previa"],
    "在这里查看样张": ["to see a preview here", "para ver una vista previa"],
    "原始": ["Original", "Original"],
    "输出": ["Output", "Salida"],
    "格式": ["Format", "Formato"],
    "文件名": ["Filename", "Nombre de archivo"],
    "结果": ["Result", "Resultado"],
    "EXIF 元数据": ["EXIF metadata", "Metadatos EXIF"],
    "收起": ["Collapse", "Contraer"],
    "展开": ["Expand", "Expandir"],
    "IMGRESIZER WEB — 单文件 WASM 工具": ["IMGRESIZER WEB — Single-file WASM tool", "IMGRESIZER WEB — Herramienta WASM de un solo archivo"],
    "无网络请求 · 无遥测 · 图片不离开本机": ["No network requests · No telemetry · Images stay local", "Sin solicitudes de red · Sin telemetría · Imágenes locales"],
    "Chrome / Edge · File System Access API": ["Chrome / Edge · File System Access API", "Chrome / Edge · File System Access API"],
    "快捷操作": ["Quick actions", "Acciones rápidas"],
    "设置": ["Settings", "Ajustes"],
    "信息": ["Info", "Info"],
    "导出": ["Export", "Exportar"],
    "开始": ["Start", "Iniciar"],
    "大图预览": ["Image viewer", "Visor de imágenes"],
    "对比原图与输出": ["Compare original and output", "Comparar original y salida"],
    "原图": ["Original", "Original"],
    "输出结果": ["Output", "Resultado"],
    "缩放": ["Zoom", "Zoom"],
    "缩小": ["Zoom out", "Alejar"],
    "缩小 (−)": ["Zoom out (−)", "Alejar (−)"],
    "适应窗口 (0)": ["Fit to window (0)", "Ajustar a ventana (0)"],
    "适应": ["Fit", "Ajustar"],
    "原始像素 (1)": ["Actual pixels (1)", "Píxeles reales (1)"],
    "放大": ["Zoom in", "Acercar"],
    "放大 (+)": ["Zoom in (+)", "Acercar (+)"],
    "关闭大图预览": ["Close image viewer", "Cerrar visor"],
    "上一张": ["Previous image", "Imagen anterior"],
    "下一张": ["Next image", "Imagen siguiente"],
    "图片预览": ["Image preview", "Vista previa"],
    "高清瓦片预览": ["HD tile preview", "Vista previa de teselas HD"],
    "显影中…": ["Developing…", "Revelando…"],
    "滚轮缩放 · 拖动平移 · 双击切换 100% · 单击空白处关闭 · ← → 切换 · Esc 关闭": ["Wheel to zoom · Drag to pan · Double-click for 100% · Click blank space to close · ← → navigate · Esc close", "Rueda para zoom · Arrastrar para mover · Doble clic para 100% · Clic en vacío para cerrar · ← → navegar · Esc cerrar"],
    "EXIF 信息": ["EXIF info", "Info EXIF"],
    "勾选此图": ["Select this image", "Seleccionar esta imagen"],
    "取消勾选": ["Deselect", "Deseleccionar"],

    // ---- presets, save & empty state ----
    "标准 1920": ["Standard 1920", "Estándar 1920"],
    "网页 WebP 1600": ["Web WebP 1600", "Web WebP 1600"],
    "缩略图 800": ["Thumbnail 800", "Miniatura 800"],
    "自定义设置（未保存）": ["Custom settings (unsaved)", "Ajustes personalizados (sin guardar)"],
    "内置配方": ["Built-in recipes", "Recetas integradas"],
    "我的配方": ["My recipes", "Mis recetas"],
    "请给配方起一个名字": ["Please name the recipe", "Pon un nombre a la receta"],
    "自定义配方已达上限（40 个），请先删除不用的配方": ["Recipe limit reached (40). Delete one first.", "Límite de recetas (40). Borra una primero."],
    "已恢复默认设置": ["Defaults restored", "Valores restaurados"],
    "未命名文件夹": ["Untitled folder", "Carpeta sin nombre"],
    "继续上次文件夹": ["Resume last folder", "Reanudar última carpeta"],
    "最近：": ["Recent: ", "Reciente: "],
    "界面语言": ["Interface language", "Idioma de la interfaz"],
    "跟随浏览器语言": ["Follow browser language", "Seguir el idioma del navegador"],
    "简体中文": ["Simplified Chinese", "Chino simplificado"],
    "已应用配方：{name}": ["Applied recipe: {name}", "Receta aplicada: {name}"],
    "已更新配方：{name}": ["Updated recipe: {name}", "Receta actualizada: {name}"],
    "已保存配方：{name}": ["Saved recipe: {name}", "Receta guardada: {name}"],
    "已删除配方：{name}": ["Deleted recipe: {name}", "Receta eliminada: {name}"],
    "导入的图片": ["Imported images", "Imágenes importadas"],
    "选择图片导入后开始": ["Import images to start", "Importa imágenes para comenzar"],
    "请选择图片导入": ["Please import images", "Importa imágenes"],
    "文件夹内没有支持的图片": ["No supported images in this folder", "No hay imágenes compatibles en esta carpeta"],
    "没有找到支持的图片（JPG / PNG / WebP / BMP / GIF / TIFF）": ["No supported images found (JPG / PNG / WebP / BMP / GIF / TIFF)", "No se encontraron imágenes compatibles (JPG / PNG / WebP / BMP / GIF / TIFF)"],
    "这个文件夹里没有找到支持的图片（JPG / PNG / WebP / BMP / GIF / TIFF）": ["No supported images found in this folder (JPG / PNG / WebP / BMP / GIF / TIFF)", "No se encontraron imágenes compatibles en esta carpeta (JPG / PNG / WebP / BMP / GIF / TIFF)"],

    // ---- validation & recipe text ----
    "未知错误": ["Unknown error", "Error desconocido"],
    "请输入大于 0 的短边像素": ["Enter a short-edge value greater than 0", "Introduce un valor de lado corto mayor que 0"],
    "请输入大于 0 的长边像素": ["Enter a long-edge value greater than 0", "Introduce un valor de lado largo mayor que 0"],
    "目标像素过大": ["Pixel target is too large", "El objetivo de píxeles es demasiado grande"],
    "限定框至少填写宽度或高度": ["Enter width or height for the fit box", "Introduce ancho o alto para el recuadro"],
    "限定框数值过大": ["Fit-box value is too large", "El valor del recuadro es demasiado grande"],
    "请输入大于 0 的缩放比例": ["Enter a scale greater than 0", "Introduce una escala mayor que 0"],
    "缩放比例不能超过 1000%": ["Scale cannot exceed 1000%", "La escala no puede superar 1000 %"],
    "请输入有效的子文件夹名称": ["Enter a valid subfolder name", "Introduce un nombre válido de subcarpeta"],
    "短边 —": ["Short edge —", "Lado corto —"],
    "长边 —": ["Long edge —", "Lado largo —"],
    "限定框 —": ["Fit box —", "Recuadro —"],
    "等比缩放 {n}%": ["Scale {n}%", "Escala {n}%"],
    "百分比 —": ["Percentage —", "Porcentaje —"],
    "不缩放 · 仅清理": ["No resize · Metadata only", "Sin escalar · Solo limpiar"],
    "保持原格式": ["Keep original format", "Mantener formato original"],
    "PNG 无损": ["PNG lossless", "PNG sin pérdida"],
    "质量 {q} · ": ["Quality {q} · ", "Calidad {q} · "],
    "子文件夹 {sub}/{suffix}": ["Subfolder {sub}/{suffix}", "Subcarpeta {sub}/{suffix}"],
    "同目录 {suffix}": ["Same folder {suffix}", "Misma carpeta {suffix}"],
    "（不加后缀）": ["(no suffix)", "(sin sufijo)"],
    "自动引擎": ["Auto engine", "Motor automático"],
    "短边 {n}px": ["Short edge {n}px", "Lado corto {n}px"],
    "长边 {n}px": ["Long edge {n}px", "Lado largo {n}px"],
    "限定框 {w}×{h}": ["Fit {w}×{h}", "Ajustar {w}×{h}"],
    "缩放 {n}%": ["Scale {n}%", "Escala {n}%"],
    "ZIP 导出": ["ZIP export", "Exportar ZIP"],
    "已选 {n} 张 · {recipe}": ["{n} selected · {recipe}", "{n} seleccionadas · {recipe}"],

    // ---- runtime status ----
    "处理核心初始化失败": ["Processing core failed to initialize", "Falló la inicialización del núcleo"],
    "浏览器不支持目录写入": ["Browser does not support folder write", "El navegador no admite escritura en carpetas"],
    "正在扫描并读取图片信息…": ["Scanning and reading image info…", "Escaneando y leyendo información…"],
    "正在准备处理…": ["Preparing to process…", "Preparando procesamiento…"],
    "正在请求写入权限…": ["Requesting write permission…", "Solicitando permiso de escritura…"],
    "正在处理并生成导出结果…": ["Processing and preparing export…", "Procesando y preparando exportación…"],
    "正在写入输出文件…": ["Writing output files…", "Escribiendo archivos de salida…"],
    "请勾选至少一张可处理的图片": ["Select at least one processable image", "Selecciona al menos una imagen procesable"],
    "请先勾选至少一张图片": ["Please select at least one image first", "Selecciona al menos una imagen primero"],
    "正在检测图片信息…": ["Reading image information…", "Leyendo información de imágenes…"],
    "正在扫描文件夹…": ["Scanning folder…", "Escaneando carpeta…"],
    "正在读取导入的文件…": ["Reading imported files…", "Leyendo archivos importados…"],
    "读取中": ["Reading", "Leyendo"],
    "读取中…": ["Reading…", "Leyendo…"],
    "待处理": ["Pending", "Pendiente"],
    "处理中": ["Processing", "Procesando"],
    "已完成": ["Done", "Completado"],
    "失败": ["Failed", "Fallido"],
    "无法读取": ["Unreadable", "Ilegible"],
    "无预览": ["No preview", "Sin vista previa"],
    "显影中": ["Developing", "Revelando"],
    "读取文件夹失败：{err}": ["Failed to read folder: {err}", "Falló al leer carpeta: {err}"],
    "无法打开文件夹：{err}": ["Could not open folder: {err}", "No se pudo abrir la carpeta: {err}"],
    "当前浏览器不支持继续上次文件夹": ["This browser cannot resume folders", "Este navegador no puede reanudar carpetas"],
    "当前浏览器不支持目录写入，请使用桌面版 Chrome 或 Edge": ["Folder write is unsupported; use desktop Chrome or Edge", "Escritura no admitida; usa Chrome o Edge de escritorio"],
    "已载入 {n} 张图片，其中 {bad} 张无法读取": ["Loaded {n} images; {bad} unreadable", "Cargadas {n} imágenes; {bad} ilegibles"],
    "已载入 {n} 张图片": ["Loaded {n} images", "Cargadas {n} imágenes"],
    "无法读取图片信息": ["Could not read image info", "No se pudo leer la información"],
    "根目录": ["Root folder", "Carpeta raíz"],
    "导入文件": ["Imported file", "Archivo importado"],
    "EXIF 方向 {n}": ["EXIF orientation {n}", "Orientación EXIF {n}"],
    "选择 {name}": ["Select {name}", "Seleccionar {name}"],
    "缩略图缓存：{bytes}（{count} 张）· 信息 {meta} 条": ["Thumbnail cache: {bytes} ({count} images) · {meta} info entries", "Caché: {bytes} ({count} imágenes) · {meta} entradas"],
    "缩略图缓存：{bytes}（{count} 张）": ["Thumbnail cache: {bytes} ({count} images)", "Caché de miniaturas: {bytes} ({count} imágenes)"],
    "缩略图缓存：{bytes} · 信息 {meta} 条": ["Thumbnail cache: {bytes} · {meta} info entries", "Caché de miniaturas: {bytes} · {meta} entradas"],
    "本地缓存已清除（缩略图、图片信息、EXIF；当前画面保留）": ["Local cache cleared (thumbnails, image info, EXIF); current view kept", "Caché local borrada (miniaturas, información, EXIF); vista actual conservada"],
    "处理已中断": ["Processing interrupted", "Procesamiento interrumpido"],
    "处理中断：{err}": ["Processing interrupted: {err}", "Procesamiento interrumpido: {err}"],

    // ---- errors / processing ----
    "没有写入权限（请在浏览器提示中允许编辑文件）": ["No write permission (allow file editing in the browser prompt)", "Sin permiso de escritura (permite editar archivos en el aviso)"],
    "文件被占用或只读，无法写入": ["File is locked or read-only", "El archivo está bloqueado o es de solo lectura"],
    "磁盘空间不足或配额受限": ["Not enough disk space or quota exceeded", "Espacio insuficiente o cuota excedida"],
    "文件或文件夹不存在，可能已被移动或删除": ["File or folder not found; it may have moved", "Archivo o carpeta no encontrado; puede haberse movido"],
    "浏览器阻止了访问（请用 Chrome / Edge 打开本地页面或 localhost）": ["Browser blocked access (open with Chrome / Edge via file or localhost)", "El navegador bloqueó el acceso (abre con Chrome/Edge por archivo o localhost)"],
    "无法修改该文件": ["Cannot modify this file", "No se puede modificar este archivo"],
    "操作被中断": ["Operation aborted", "Operación interrumpida"],
    "图片过大或解码失败，已跳过": ["Image too large or decode failed; skipped", "Imagen demasiado grande o fallo de decodificación; omitida"],
    "处理核心尚未就绪": ["Processing core is not ready", "El núcleo no está listo"],
    "处理核心异常退出": ["Processing core exited unexpectedly", "El núcleo terminó inesperadamente"],
    "图像生成失败": ["Image generation failed", "Falló la generación de imagen"],
    "图像线程异常退出": ["Image worker exited unexpectedly", "El worker de imagen terminó inesperadamente"],
    "未知的请求类型": ["Unknown request type", "Tipo de solicitud desconocido"],
    "缺少图片文件": ["Missing image file", "Falta el archivo de imagen"],
    "缺少图像数据": ["Missing image data", "Faltan datos de imagen"],
    "缺少目标尺寸": ["Missing target dimensions", "Faltan dimensiones de destino"],
    "缺少图片数据": ["Missing image data", "Faltan datos de imagen"],
    "当前浏览器不支持后台图像处理": ["Background image processing is unsupported", "El procesamiento en segundo plano no es compatible"],
    "无法创建画布": ["Cannot create canvas", "No se puede crear el lienzo"],
    "无法生成图像": ["Cannot generate image", "No se puede generar la imagen"],
    "当前浏览器不支持 WebP 编码": ["This browser cannot encode WebP", "Este navegador no puede codificar WebP"],
    "当前浏览器不支持原生图像管线": ["Native image pipeline is unsupported", "La tubería nativa no es compatible"],
    "原生解码失败": ["Native decode failed", "Falló la decodificación nativa"],
    "原生引擎不支持输出格式 {fmt}": ["Native engine cannot output {fmt}", "El motor nativo no admite {fmt}"],
    "原生编码器返回了 {type}": ["Native encoder returned {type}", "El codificador nativo devolvió {type}"],
    "处理失败": ["Processing failed", "Procesamiento fallido"],
    "处理结果为空": ["Empty processing result", "Resultado de procesamiento vacío"],
    "无法找到可用的输出文件名": ["Could not find an available output filename", "No se encontró un nombre de salida disponible"],
    "无法获取写入权限：{err}": ["Could not get write permission: {err}", "No se obtuvo permiso de escritura: {err}"],
    "没有写入权限，无法输出文件。请在浏览器弹窗中允许编辑文件后重试。": ["No write permission. Allow file editing in the browser prompt and retry.", "Sin permiso de escritura. Permite editar archivos en el aviso y reintenta."],
    "无法创建子文件夹：{err}": ["Could not create subfolder: {err}", "No se pudo crear la subcarpeta: {err}"],
    "正在停止（当前图片完成后停止）…": ["Stopping (current image will finish)…", "Deteniendo (terminará la imagen actual)…"],
    "正在处理图片…": ["Processing images…", "Procesando imágenes…"],
    "原生引擎处理中…": ["Native engine processing…", "Procesando con motor nativo…"],
    "WASM Lanczos3 处理中…": ["WASM Lanczos3 processing…", "Procesando con WASM Lanczos3…"],
    "（回退）": [" (fallback)", " (respaldo)"],
    "原文件夹（同名自动追加序号）": ["Original folder (duplicates get a number)", "Carpeta original (duplicados reciben número)"],
    "子文件夹 <b>{name}/</b>": ["Subfolder <b>{name}/</b>", "Subcarpeta <b>{name}/</b>"],

    // ---- summary / ZIP ----
    "已停止": ["Stopped", "Detenido"],
    "部分完成": ["Partially done", "Parcialmente completado"],
    "成功 <b>{ok}</b> 张，失败 <b>{failed}</b> 张。{tail}": ["<b>{ok}</b> succeeded, <b>{failed}</b> failed. {tail}", "<b>{ok}</b> correctas, <b>{failed}</b> fallidas. {tail}"],
    "成功处理 <b>{ok}</b> 张图片。{tail}": ["Processed <b>{ok}</b> images. {tail}", "Se procesaron <b>{ok}</b> imágenes. {tail}"],
    "点击「下载 ZIP」保存到本机，或使用系统分享。": ["Click Download ZIP to save locally, or use Share.", "Pulsa Descargar ZIP o usa Compartir."],
    "已停止：成功 <b>{ok}</b> 张，失败 <b>{failed}</b> 张，跳过 <b>{skipped}</b> 张。{tail}": ["Stopped: <b>{ok}</b> succeeded, <b>{failed}</b> failed, <b>{skipped}</b> skipped. {tail}", "Detenido: <b>{ok}</b> correctas, <b>{failed}</b> fallidas, <b>{skipped}</b> omitidas. {tail}"],
    "已处理的结果仍可导出。": ["Processed results can still be exported.", "Los resultados procesados aún se pueden exportar."],
    "成功处理 <b>{ok}</b> 张图片，已写入{where}。": ["Processed <b>{ok}</b> images into {where}.", "Se procesaron <b>{ok}</b> imágenes en {where}."],
    "已停止：成功 <b>{ok}</b> 张，失败 <b>{failed}</b> 张，跳过 <b>{skipped}</b> 张。已完成的文件保留在{where}。": ["Stopped: <b>{ok}</b> succeeded, <b>{failed}</b> failed, <b>{skipped}</b> skipped. Finished files remain in {where}.", "Detenido: <b>{ok}</b> correctas, <b>{failed}</b> fallidas, <b>{skipped}</b> omitidas. Los archivos terminados siguen en {where}."],
    "成功 <b>{ok}</b> 张，失败 <b>{failed}</b> 张。输出位置：{where}。": ["<b>{ok}</b> succeeded, <b>{failed}</b> failed. Output: {where}.", "<b>{ok}</b> correctas, <b>{failed}</b> fallidas. Salida: {where}."],
    "处理结束：成功 {ok} 张，失败 {failed} 张{extra}": ["Finished: {ok} succeeded, {failed} failed{extra}", "Finalizado: {ok} correctas, {failed} fallidas{extra}"],
    "，跳过 {n} 张": [", {n} skipped", ", {n} omitidas"],
    "全部完成：{ok} 张图片已生成，可下载或分享": ["All done: {ok} images ready to download or share", "Listo: {ok} imágenes listas para descargar o compartir"],
    "全部完成：{ok} 张图片已保存": ["All done: {ok} images saved", "Listo: {ok} imágenes guardadas"],
    "打包中…": ["Packing…", "Empaquetando…"],
    "打包中… {pct}%": ["Packing… {pct}%", "Empaquetando… {pct}%"],
    "还没有可导出的处理结果": ["No exportable results yet", "Aún no hay resultados para exportar"],
    "已导出 ZIP：{n} 张图片": ["Exported ZIP with {n} images", "ZIP exportado con {n} imágenes"],
    "导出失败：{err}": ["Export failed: {err}", "Falló la exportación: {err}"],
    "当前环境不支持文件分享，请改用「下载 ZIP」": ["File sharing is unsupported; use Download ZIP", "No se admite compartir archivos; usa Descargar ZIP"],
    "当前环境不支持分享 ZIP 文件，请改用「下载 ZIP」": ["ZIP sharing is unsupported; use Download ZIP", "No se admite compartir ZIP; usa Descargar ZIP"],
    "ImgResizer 导出": ["ImgResizer export", "Exportación de ImgResizer"],
    "已调起系统分享": ["System share sheet opened", "Se abrió compartir del sistema"],
    "已通过系统分享导出": ["Exported via system share", "Exportado mediante compartir del sistema"],
    "系统要求重新点击分享，请再次点击「分享」": ["Your browser needs a fresh tap to share; click Share again", "El navegador necesita un toque nuevo para compartir; pulsa Compartir de nuevo"],
    "导出结果": ["Export results", "Exportar resultados"],
    "可导出": ["Ready to export", "Listo para exportar"],
    "分享失败：{err}": ["Share failed: {err}", "Falló al compartir: {err}"],

    // ---- preview / EXIF panel ----
    "无法读取：{err}": ["Unreadable: {err}", "Ilegible: {err}"],
    "已写入 {name} · {size} · {eng}{fb}": ["Written {name} · {size} · {eng}{fb}", "Escrito {name} · {size} · {eng}{fb}"],
    "失败：{err}": ["Failed: {err}", "Fallido: {err}"],
    "浏览器原生": ["Browser native", "Nativo del navegador"],
    "原生失败已回退": ["native failed, fell back", "fallo nativo, usado respaldo"],
    "文件信息": ["File info", "Información del archivo"],
    "路径": ["Path", "Ruta"],
    "输入格式": ["Input format", "Formato de entrada"],
    "文件大小": ["File size", "Tamaño de archivo"],
    "EXIF 方向": ["EXIF orientation", "Orientación EXIF"],
    "正常": ["Normal", "Normal"],
    "输出规则": ["Output rule", "Regla de salida"],
    "输出文件": ["Output file", "Archivo de salida"],
    "输出大小": ["Output size", "Tamaño de salida"],
    "处理结果": ["Processing result", "Resultado del procesamiento"],
    "无法预览此图片": ["Cannot preview this image", "No se puede previsualizar"],
    "无法生成预览": ["Cannot generate preview", "No se puede generar la vista previa"],
    "无法读取此文件的元数据": ["Cannot read this file's metadata", "No se pueden leer los metadatos"],
    "点选任意图片查看完整 EXIF 元数据": ["Select any image to see full EXIF metadata", "Selecciona una imagen para ver los metadatos EXIF"],
    "正在读取 EXIF 元数据…": ["Reading EXIF metadata…", "Leyendo metadatos EXIF…"],
    "正在本机解析 EXIF，不会上传图片。": ["EXIF is parsed locally; images are not uploaded.", "EXIF se procesa localmente; las imágenes no se cargan."],
    "输出文件仍会剥离全部元数据。": ["Output files still strip all metadata.", "Los archivos de salida eliminan todos los metadatos."],
    "读取 EXIF 失败：{err}": ["EXIF read failed: {err}", "Falló la lectura EXIF: {err}"],
    "未发现可读取的 EXIF 元数据（PNG / WebP 或该文件不含 EXIF）。": ["No readable EXIF found (PNG / WebP or no EXIF).", "No se encontró EXIF legible (PNG/WebP o sin EXIF)."],
    "标签 #{id}": ["Tag #{id}", "Etiqueta #{id}"],
    "共 {n} 项 EXIF 字段。输出文件始终剥离 EXIF / GPS 等全部元数据，不会保留以上信息。{skip}": ["{n} EXIF fields. Output always strips EXIF/GPS metadata. {skip}", "{n} campos EXIF. La salida elimina EXIF/GPS. {skip}"],
    "未发现 EXIF 字段。输出文件仍会剥离全部元数据。{skip}": ["No EXIF fields found. Output still strips all metadata. {skip}", "No hay campos EXIF. La salida elimina todos los metadatos. {skip}"],
    " MakerNote 已跳过。": [" MakerNote skipped.", " MakerNote omitido."],
    "空文件": ["Empty file", "Archivo vacío"],
    "EXIF 返回为空": ["EXIF result was empty", "El resultado EXIF estaba vacío"],
    "EXIF 解析失败": ["EXIF parse failed", "Falló el análisis EXIF"],
    "相机与镜头": ["Camera & lens", "Cámara y lente"],
    "曝光与色彩": ["Exposure & color", "Exposición y color"],
    "时间记录": ["Timestamps", "Fechas y horas"],
    "图像信息": ["Image information", "Información de imagen"],
    "GPS 位置": ["GPS location", "Ubicación GPS"],
    "其他 EXIF": ["Other EXIF", "Otros EXIF"],

    // ---- lightbox ----
    "当前不是全分辨率纹理，100% 改用原图显示": ["Not full resolution yet; using the original for 100%", "Aún no hay textura completa; se usa el original al 100 %"],
    "此格式无法在浏览器中预览（TIFF 等），可在检视窗查看信息。": ["This format cannot be previewed in the browser (TIFF, etc.); see the inspector.", "Este formato no se puede previsualizar (TIFF, etc.); consulta el inspector."],
    "输出结果暂不可预览": ["Output preview is not available yet", "La vista previa de salida aún no está disponible"],
    "无法解码此图片": ["Cannot decode this image", "No se puede decodificar esta imagen"],
    "后缀已按当前规则自动生成": ["Suffix regenerated from the current rule", "Sufijo regenerado según la regla actual"],
    "处理核心初始化失败：{err}。请使用桌面版 Chrome / Edge 打开本页面。": ["Processing core failed: {err}. Open this page in desktop Chrome / Edge.", "Falló el núcleo: {err}. Abre esta página en Chrome/Edge de escritorio."],

    // ---- orientation labels ----
    "正常（不旋转）": ["Normal (no rotation)", "Normal (sin rotación)"],
    "水平镜像": ["Mirror horizontal", "Espejo horizontal"],
    "旋转 180°": ["Rotate 180°", "Rotar 180°"],
    "垂直镜像": ["Mirror vertical", "Espejo vertical"],
    "转置（镜像后旋转 90°）": ["Transpose (mirror + 90°)", "Transponer (espejo + 90°)"],
    "顺时针旋转 90°": ["Rotate 90° CW", "Rotar 90° a la derecha"],
    "逆时针旋转 90°（转置镜像）": ["Rotate 90° CCW (transverse)", "Rotar 90° a la izquierda (transversa)"],
    "逆时针旋转 90°": ["Rotate 90° CCW", "Rotar 90° a la izquierda"],

    // ---- EXIF tag labels ----
    "子文件类型": ["Subfile type", "Tipo de subarchivo"],
    "图像宽度": ["Image width", "Ancho de imagen"],
    "图像高度": ["Image height", "Alto de imagen"],
    "位深": ["Bits per sample", "Bits por muestra"],
    "压缩方式": ["Compression", "Compresión"],
    "光度解释": ["Photometric interpretation", "Interpretación fotométrica"],
    "图像描述": ["Image description", "Descripción"],
    "相机厂商": ["Camera make", "Fabricante"],
    "相机型号": ["Camera model", "Modelo de cámara"],
    "条带偏移": ["Strip offsets", "Desplazamientos de banda"],
    "方向": ["Orientation", "Orientación"],
    "每像素样本数": ["Samples per pixel", "Muestras por píxel"],
    "每行条带数": ["Rows per strip", "Filas por banda"],
    "条带字节数": ["Strip byte counts", "Bytes por banda"],
    "水平分辨率": ["X resolution", "Resolución X"],
    "垂直分辨率": ["Y resolution", "Resolución Y"],
    "平面配置": ["Planar configuration", "Configuración planar"],
    "分辨率单位": ["Resolution unit", "Unidad de resolución"],
    "处理软件": ["Software", "Software"],
    "修改时间": ["Modify date", "Fecha de modificación"],
    "作者": ["Artist", "Autor"],
    "预测器": ["Predictor", "Predictor"],
    "色彩表": ["Color map", "Mapa de color"],
    "瓦片宽度": ["Tile width", "Ancho de tesela"],
    "瓦片高度": ["Tile height", "Alto de tesela"],
    "瓦片偏移": ["Tile offsets", "Desplazamientos de tesela"],
    "瓦片字节数": ["Tile byte counts", "Bytes de tesela"],
    "子图像": ["Sub-IFD", "Sub-IFD"],
    "额外样本": ["Extra samples", "Muestras extra"],
    "样本格式": ["Sample format", "Formato de muestra"],
    "JPEG 缩略图偏移": ["JPEG thumbnail offset", "Desplazamiento de miniatura JPEG"],
    "JPEG 缩略图长度": ["JPEG thumbnail length", "Longitud de miniatura JPEG"],
    "YCbCr 系数": ["YCbCr coefficients", "Coeficientes YCbCr"],
    "YCbCr 子采样": ["YCbCr subsampling", "Submuestreo YCbCr"],
    "YCbCr 定位": ["YCbCr positioning", "Posicionamiento YCbCr"],
    "参考黑白值": ["Reference black/white", "Referencia negro/blanco"],
    "版权": ["Copyright", "Derechos de autor"],
    "曝光时间": ["Exposure time", "Tiempo de exposición"],
    "光圈值": ["F-number", "Número f"],
    "IPTC 元数据": ["IPTC metadata", "Metadatos IPTC"],
    "Photoshop 信息": ["Photoshop info", "Información de Photoshop"],
    "EXIF IFD 偏移": ["EXIF IFD offset", "Desplazamiento IFD EXIF"],
    "曝光程序": ["Exposure program", "Programa de exposición"],
    "GPS IFD 偏移": ["GPS IFD offset", "Desplazamiento IFD GPS"],
    "ISO 感光度": ["ISO speed", "Sensibilidad ISO"],
    "感光度类型": ["Sensitivity type", "Tipo de sensibilidad"],
    "标准输出感光度": ["Standard output sensitivity", "Sensibilidad estándar"],
    "推荐曝光指数": ["Recommended exposure index", "Índice de exposición recomendado"],
    "ISO 速度": ["ISO speed latitude", "Latitud ISO"],
    "ISO 速度纬度": ["ISO speed latitude", "Latitud de velocidad ISO"],
    "ISO 速度经度": ["ISO speed longitude", "Longitud de velocidad ISO"],
    "EXIF 版本": ["EXIF version", "Versión EXIF"],
    "拍摄时间": ["Date/time original", "Fecha/hora original"],
    "数字化时间": ["Date/time digitized", "Fecha/hora digitalizada"],
    "组件配置": ["Components configuration", "Configuración de componentes"],
    "压缩位/像素": ["Compressed bits per pixel", "Bits comprimidos por píxel"],
    "快门速度值": ["Shutter speed value", "Velocidad de obturación"],
    "光圈值（APEX）": ["Aperture value (APEX)", "Apertura (APEX)"],
    "亮度值": ["Brightness value", "Brillo"],
    "曝光补偿": ["Exposure bias", "Compensación de exposición"],
    "最大光圈": ["Max aperture", "Apertura máxima"],
    "主体距离": ["Subject distance", "Distancia al sujeto"],
    "测光模式": ["Metering mode", "Modo de medición"],
    "光源": ["Light source", "Fuente de luz"],
    "闪光灯": ["Flash", "Flash"],
    "焦距": ["Focal length", "Distancia focal"],
    "主体区域": ["Subject area", "Área del sujeto"],
    "MakerNote": ["MakerNote", "MakerNote"],
    "用户注释": ["User comment", "Comentario"],
    "亚秒（修改）": ["Subsec time (modify)", "Subsegundo (modificación)"],
    "亚秒（拍摄）": ["Subsec time (original)", "Subsegundo (captura)"],
    "亚秒（数字化）": ["Subsec time (digitized)", "Subsegundo (digitalización)"],
    "FlashPix 版本": ["FlashPix version", "Versión FlashPix"],
    "色彩空间": ["Color space", "Espacio de color"],
    "有效像素宽": ["Pixel X dimension", "Dimensión X"],
    "有效像素高": ["Pixel Y dimension", "Dimensión Y"],
    "相关声音文件": ["Related sound file", "Archivo de sonido"],
    "互操作 IFD 偏移": ["Interop IFD offset", "Desplazamiento IFD interop"],
    "闪光能量": ["Flash energy", "Energía del flash"],
    "空间频率响应": ["Spatial frequency response", "Respuesta espacial"],
    "焦距（35mm 等效）": ["Focal length (35mm eq.)", "Distancia focal (eq. 35 mm)"],
    "焦距（35mm）": ["Focal length in 35mm", "Distancia focal en 35 mm"],
    "焦距（35mm 胶片）": ["Focal length (35mm film)", "Distancia focal (película 35 mm)"],
    "主体位置": ["Subject location", "Ubicación del sujeto"],
    "曝光指数": ["Exposure index", "Índice de exposición"],
    "传感方式": ["Sensing method", "Método de sensor"],
    "文件来源": ["File source", "Origen del archivo"],
    "场景类型": ["Scene type", "Tipo de escena"],
    "CFA 模式": ["CFA pattern", "Patrón CFA"],
    "自定义渲染": ["Custom rendered", "Renderizado personalizado"],
    "曝光模式": ["Exposure mode", "Modo de exposición"],
    "白平衡": ["White balance", "Balance de blancos"],
    "数码变焦倍率": ["Digital zoom ratio", "Ratio de zoom digital"],
    "35mm 等效焦距": ["Focal length (35mm eq.)", "Distancia focal (eq. 35 mm)"],
    "场景拍摄类型": ["Scene capture type", "Tipo de captura"],
    "增益控制": ["Gain control", "Control de ganancia"],
    "对比度": ["Contrast", "Contraste"],
    "饱和度": ["Saturation", "Saturación"],
    "锐度": ["Sharpness", "Nitidez"],
    "设备设置": ["Device setting description", "Descripción del dispositivo"],
    "主体距离范围": ["Subject distance range", "Rango de distancia"],
    "图像唯一 ID": ["Image unique ID", "ID único de imagen"],
    "相机所有者": ["Camera owner name", "Propietario de cámara"],
    "机身序列号": ["Body serial number", "Número de serie"],
    "镜头规格": ["Lens specification", "Especificación de lente"],
    "镜头厂商": ["Lens make", "Fabricante de lente"],
    "镜头型号": ["Lens model", "Modelo de lente"],
    "镜头序列号": ["Lens serial number", "N.º de serie de lente"],
    "Gamma": ["Gamma", "Gamma"],
    "GPS 版本": ["GPS version", "Versión GPS"],
    "纬度方向": ["Latitude ref", "Ref. de latitud"],
    "纬度": ["Latitude", "Latitud"],
    "经度方向": ["Longitude ref", "Ref. de longitud"],
    "经度": ["Longitude", "Longitud"],
    "海拔方向": ["Altitude ref", "Ref. de altitud"],
    "海拔": ["Altitude", "Altitud"],
    "GPS 时间": ["GPS time", "Hora GPS"],
    "GPS 卫星": ["GPS satellites", "Satélites GPS"],
    "GPS 状态": ["GPS status", "Estado GPS"],
    "测量模式": ["Measurement mode", "Modo de medición"],
    "精度因子": ["DOP", "DOP"],
    "速度方向": ["Speed ref", "Ref. de velocidad"],
    "速度": ["Speed", "Velocidad"],
    "移动方向参考": ["Track ref", "Ref. de rumbo"],
    "移动方向": ["Track", "Rumbo"],
    "图像方向参考": ["Image direction ref", "Ref. de dirección"],
    "图像方向": ["Image direction", "Dirección de imagen"],
    "地图基准": ["Map datum", "Datum"],
    "目标纬度方向": ["Dest latitude ref", "Ref. latitud destino"],
    "目标纬度": ["Dest latitude", "Latitud destino"],
    "目标经度方向": ["Dest longitude ref", "Ref. longitud destino"],
    "目标经度": ["Dest longitude", "Longitud destino"],
    "目标方位参考": ["Dest bearing ref", "Ref. rumbo destino"],
    "目标方位": ["Dest bearing", "Rumbo destino"],
    "目标距离参考": ["Dest distance ref", "Ref. distancia destino"],
    "目标距离": ["Dest distance", "Distancia destino"],
    "处理方式": ["Processing method", "Método de procesamiento"],
    "区域信息": ["Area information", "Información de área"],
    "GPS 日期": ["GPS date", "Fecha GPS"],
    "差分校正": ["Differential correction", "Corrección diferencial"],
    "水平定位误差": ["Horizontal position error", "Error horizontal"],
    "纬度（十进制度）": ["Latitude (decimal degrees)", "Latitud (grados decimales)"],
    "经度（十进制度）": ["Longitude (decimal degrees)", "Longitud (grados decimales)"],

    // ---- interpolated / dynamic variants ----
    "已自动保存 · 配方已修改{clock}": ["Auto-saved · recipe modified{clock}", "Guardado · receta modificada{clock}"],
    "设置已自动保存{clock}": ["Settings auto-saved{clock}", "Ajustes guardados{clock}"],
    "挑选图片，<br>处理后带走。": ["Pick images,<br>process, take away.", "Elige imágenes,<br>procesa y llévate."],
    "先把一个文件夹<br>放到台面上。": ["Put a folder<br>on the table.", "Coloca una carpeta<br>sobre la mesa."],
    "<li>适合手机 / 平板 / 无法写入目录的浏览器</li><li>图片只在本机处理，不会上传；缩略图、预览、图片信息、EXIF 与高清瓦片缓存保存在浏览器本地，可随时清除</li><li>可导出 ZIP，或通过系统分享面板发送</li>": ["<li>For phones / tablets / browsers without folder write</li><li>Images are processed locally, never uploaded; thumbnails, previews, image info, EXIF and HD tile caches stay in your browser and can be cleared anytime</li><li>Export ZIP or send via system share</li>", "<li>Para móviles / tablets / navegadores sin escritura</li><li>Las imágenes se procesan localmente y nunca se suben; las cachés de miniaturas, vistas previas, información, EXIF y teselas HD quedan en tu navegador y pueden borrarse cuando quieras</li><li>Exporta ZIP o comparte</li>"],
    "<li>需要桌面版 Chrome / Edge（支持目录读写）</li><li>图片只在本机处理，不会上传；缩略图、预览、图片信息、EXIF 与高清瓦片缓存保存在浏览器本地，可随时清除</li><li>支持 JPG · PNG · WebP · BMP · GIF · TIFF</li>": ["<li>Requires desktop Chrome / Edge (folder read/write)</li><li>Images are processed locally, never uploaded; thumbnails, previews, image info, EXIF and HD tile caches stay in your browser and can be cleared anytime</li><li>Supports JPG · PNG · WebP · BMP · GIF · TIFF</li>", "<li>Requiere Chrome / Edge de escritorio</li><li>Las imágenes se procesan localmente y nunca se suben; las cachés de miniaturas, vistas previas, información, EXIF y teselas HD quedan en tu navegador y pueden borrarse cuando quieras</li><li>Admite JPG · PNG · WebP · BMP · GIF · TIFF</li>"],
    "短边 {n} px": ["Short edge {n} px", "Lado corto {n} px"],
    "长边 {n} px": ["Long edge {n} px", "Lado largo {n} px"],
    "限定框 {n} px": ["Fit box {n} px", "Recuadro {n} px"],
    "正在处理…": ["Processing…", "Procesando…"],
    "正在扫描…": ["Scanning…", "Escaneando…"],
    "开始处理并准备导出": ["Process & prepare export", "Procesar y preparar exportación"],
    "重新导入": ["Re-import", "Reimportar"],
    " · EXIF 方向 {n}": [" · EXIF orientation {n}", " · Orientación EXIF {n}"],
    "原尺寸": ["Original size", "Tamaño original"],
    "0 张": ["0 images", "0 imágenes"],
    "、": [", ", ", "],
    "正在缩放并写入…": ["Resizing and writing…", "Redimensionando y escribiendo…"],
    " · 信息 {n} 条": [" · {n} info entries", " · {n} entradas"],
    " · EXIF {n} 条": [" · {n} EXIF entries", " · {n} entradas EXIF"],
    "缩略图缓存：{bytes}{count}{meta}": ["Thumbnail cache: {bytes}{count}{meta}", "Caché de miniaturas: {bytes}{count}{meta}"],
    "缩略图缓存：{bytes}{count}{meta}{tiles}": ["Thumbnail cache: {bytes}{count}{meta}{tiles}", "Caché de miniaturas: {bytes}{count}{meta}{tiles}"],
    "缩略图缓存：{bytes}{count}{meta}{exif}{tiles}": ["Thumbnail cache: {bytes}{count}{meta}{exif}{tiles}", "Caché de miniaturas: {bytes}{count}{meta}{exif}{tiles}"],
    "清除缓存失败，请检查浏览器存储状态后重试": ["Failed to clear cache; check browser storage and try again", "No se pudo borrar la caché; revisa el almacenamiento del navegador e inténtalo de nuevo"],
    "有 {n} 个子文件夹无法读取，已跳过": ["{n} subfolders could not be read and were skipped", "{n} subcarpetas no se pudieron leer y se omitieron"],
    "设置保存失败：浏览器存储不可用或已满": ["Failed to save settings: browser storage is unavailable or full", "No se pudieron guardar los ajustes: el almacenamiento del navegador no está disponible o está lleno"],
    "保存配方失败：浏览器存储不可用或已满": ["Failed to save recipe: browser storage is unavailable or full", "No se pudo guardar la receta: el almacenamiento del navegador no está disponible o está lleno"],
    "删除配方失败：浏览器存储不可用或已满": ["Failed to delete recipe: browser storage is unavailable or full", "No se pudo eliminar la receta: el almacenamiento del navegador no está disponible o está lleno"],
    "瓦片会话初始化失败": ["Tile session initialization failed", "Falló la inicialización de la sesión de teselas"],
    "瓦片会话尚未打开": ["Tile session is not open yet", "La sesión de teselas aún no está abierta"],
    "处理核心不支持分带瓦片": ["The processing core does not support banded tiles", "El núcleo de procesamiento no admite teselas por bandas"],
    "扫描已取消": ["Scan cancelled", "Escaneo cancelado"],
    "扫描失败：{err}": ["Scan failed: {err}", "Falló el escaneo: {err}"],
    " · 高清瓦片 {n} 张 / {bytes}": [" · {n} HD tiles / {bytes}", " · {n} teselas HD / {bytes}"],
    "本地缓存已清除（缩略图、图片信息、EXIF、高清瓦片；当前画面保留）": ["Local cache cleared (thumbnails, image info, EXIF, HD tiles); current view kept", "Caché local borrada (miniaturas, información, EXIF, teselas HD); vista actual conservada"],
    "无法生成瓦片": ["Cannot generate tiles", "No se pueden generar teselas"],
    "图片过大，无法生成高清瓦片": ["Image is too large to build HD tiles", "La imagen es demasiado grande para generar teselas HD"],
    "此格式暂不支持高分辨率瓦片缓存": ["High-resolution tiles are not supported for this format", "Las teselas de alta resolución no son compatibles con este formato"],
    "TIFF 全分辨率瓦片超过 400 MP 上限": ["TIFF full-resolution tiles exceed the 400 MP limit", "Las teselas TIFF a resolución completa superan el límite de 400 MP"],
    "操作已中断": ["Operation interrupted", "Operación interrumpida"],
    "瓦片编码失败：{detail}": ["Tile encoding failed: {detail}", "Falló la codificación de teselas: {detail}"],
    "高分辨率瓦片生成失败": ["High-resolution tile build failed", "Falló la generación de teselas de alta resolución"],
    "高清加载中…": ["Loading HD detail…", "Cargando detalle HD…"],
    "（{n} 张）": [" ({n} images)", " ({n} imágenes)"],
    "原生": ["Native", "Nativo"],
    "（原生失败已回退）": [" (native failed, fell back)", " (fallo nativo, respaldo)"],
    "准备处理…": ["Preparing…", "Preparando…"],
    "准备写入…": ["Preparing to write…", "Preparando escritura…"],
    "原生引擎": ["Native engine", "Motor nativo"],
    "无法创建 2D 画布": ["Cannot create 2D canvas", "No se puede crear el lienzo 2D"],
    "当前浏览器不支持 WebP 编码，请换用 JPEG 或 PNG": ["This browser cannot encode WebP; use JPEG or PNG", "Este navegador no codifica WebP; usa JPEG o PNG"],
    "浏览器不支持原生图像管线": ["Native image pipeline is unsupported", "La tubería nativa no es compatible"],
    "当前浏览器不支持原生缩放，请使用 WASM 引擎": ["This browser cannot scale natively; using the WASM engine instead", "Este navegador no puede escalar de forma nativa; se usa el motor WASM"],
    "WASM 加载失败：{status}": ["WASM failed to load: {status}", "No se pudo cargar WASM: {status}"],
    "当前浏览器不支持后台解码": ["Background decoding is unsupported", "La decodificación en segundo plano no es compatible"],
    "解码失败": ["Decode failed", "Falló la decodificación"],

    // ---- structured errors / TIFF preview ----
    "图片为空": ["Image is empty", "La imagen está vacía"],
    "无法识别的图片格式": ["Unrecognized image format", "Formato de imagen no reconocido"],
    "图片头部信息不完整或已损坏": ["Image header is incomplete or corrupted", "La cabecera de la imagen está incompleta o dañada"],
    "暂不支持 PSD 文件，请先转换为 JPG / PNG / TIFF": ["PSD is not supported; convert it to JPG / PNG / TIFF first", "PSD no es compatible; conviértelo primero a JPG / PNG / TIFF"],
    "暂不支持 HEIC / AVIF 文件，请先转换为 JPG / PNG / TIFF": ["HEIC / AVIF is not supported; convert it to JPG / PNG / TIFF first", "HEIC / AVIF no es compatible; conviértelo primero a JPG / PNG / TIFF"],
    "暂不支持此容器格式，请先转换为 JPG / PNG / TIFF": ["This container format is not supported; convert it to JPG / PNG / TIFF first", "Este formato de contenedor no es compatible; conviértelo primero a JPG / PNG / TIFF"],
    "这是 PDF 文档，不是图片": ["This is a PDF document, not an image", "Este es un documento PDF, no una imagen"],
    "这是压缩包，不是图片": ["This is an archive, not an image", "Este es un archivo comprimido, no una imagen"],
    "暂不支持 SVG 矢量图，请先转换为 JPG / PNG / TIFF": ["SVG vector files are not supported; convert to JPG / PNG / TIFF first", "Los archivos SVG no son compatibles; conviértelos primero a JPG / PNG / TIFF"],
    "这是文本文件，不是图片": ["This is a text file, not an image", "Este es un archivo de texto, no una imagen"],
    "暂不支持此文件格式，请先转换为 JPG / PNG / TIFF": ["This file format is not supported; convert it to JPG / PNG / TIFF first", "Este formato de archivo no es compatible; conviértelo primero a JPG / PNG / TIFF"],
    "图片像素过大（约 {mp} MP），浏览器版单张上限约 100 MP": ["Image is too large (~{mp} MP); browser limit is about 100 MP", "Imagen demasiado grande (~{mp} MP); el límite del navegador es de unos 100 MP"],
    "输出尺寸 {w}×{h}（约 {mp} MP）超过浏览器版 100 MP 上限，请设置更小的目标尺寸": ["Output size {w}×{h} (~{mp} MP) exceeds the browser 100 MP limit; choose a smaller target size", "El tamaño de salida {w}×{h} (~{mp} MP) supera el límite de 100 MP del navegador; elige un tamaño menor"],
    "此 TIFF 变体（{reason}）不支持流式处理，且图片约 {mp} MP 过大": ["This TIFF variant ({reason}) cannot be streamed and the image (~{mp} MP) is too large", "Esta variante de TIFF ({reason}) no se puede procesar en streaming y la imagen (~{mp} MP) es demasiado grande"],
    "TIFF 解码失败：{detail}": ["TIFF decode failed: {detail}", "Falló la decodificación TIFF: {detail}"],
    "解码失败：{detail}": ["Decode failed: {detail}", "Falló la decodificación: {detail}"],
    "读取图片头失败：{detail}": ["Failed to read image header: {detail}", "No se pudo leer la cabecera de la imagen: {detail}"],
    "读取图片尺寸失败：{detail}": ["Failed to read image dimensions: {detail}", "No se pudieron leer las dimensiones de la imagen: {detail}"],
    "图片尺寸为 0": ["Image has zero dimensions", "La imagen tiene dimensiones cero"],
    "编码失败：{detail}": ["Encoding failed: {detail}", "Falló la codificación: {detail}"],
    "缩放失败": ["Resize failed", "Falló el redimensionado"],
    "无法预览此图片：{err}": ["Cannot preview this image: {err}", "No se puede previsualizar esta imagen: {err}"],
    "当前不是全分辨率纹理，100% 使用高分辨率预览": ["Not a full-resolution texture yet; showing the high-resolution preview at 100%", "Aún no hay textura de resolución completa; se usa la vista previa de alta resolución al 100 %"],
    "缺少 WASM 模块": ["Missing WASM module", "Falta el módulo WASM"],
    "WASM 初始化失败": ["WASM initialization failed", "Falló la inicialización de WASM"],
    "图像像素数据不完整": ["Incomplete image pixel data", "Datos de píxeles incompletos"]
  };

  // Build script (Node) imports the same dictionary to pre-render localized
  // HTML bodies; the browser path has no `module` global.
  if (typeof window === "undefined" && typeof module === "object" && module.exports) {
    module.exports = D;
    return;
  }

  const LANG_KEY = "imgresizer-lang";
  const SUPPORTED = { zh: "zh-CN", "zh-cn": "zh-CN", "zh-CN": "zh-CN", en: "en", es: "es", auto: "" };

  function detect() {
    // Static localized pages force their language; URL overrides on those
    // pages would make DOM, SEO and the language switcher disagree.
    let requested = window.__IMGRESIZER_LANG__ || "";
    if (!requested) {
      try { requested = new URLSearchParams(location.search).get("lang") || ""; } catch (_) { /* ignore */ }
    }
    if (!requested) { try { requested = localStorage.getItem(LANG_KEY) || ""; } catch (_) { /* ignore */ } }
    let raw = String(requested || "").trim().toLowerCase();
    if (!raw || raw === "auto") {
      raw = String(navigator.language || navigator.userLanguage || "en").toLowerCase();
    }
    if (raw.startsWith("zh")) return SUPPORTED.zh;
    if (raw.startsWith("es")) return SUPPORTED.es;
    return SUPPORTED.en;
  }

  const lang = detect();

  function t(text, vars) {
    const entry = D[text];
    let out = lang === "zh-CN" || !entry ? text : entry[lang === "es" ? 1 : 0];
    if (vars) {
      // Single pass: values containing "{size}" must not be substituted again
      // by a later variable (e.g. a user filename "pic_{size}.jpg").
      out = out.replace(/\{([^{}]+)\}/g, (match, key) =>
        Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match);
    }
    return out;
  }

  const ATTRS = ["title", "aria-label", "placeholder", "aria-pressed", "alt", "data-loading-label"];

  function applySeo() {
    const head = document.head;
    if (!head) return;
    const seo = window.__IMGRESIZER_SEO__ && window.__IMGRESIZER_SEO__[lang];
    if (!seo) return;
    const find = (attr, key) => head.querySelector('meta[' + attr + '="' + key + '"]');
    const set = (attr, key, value) => {
      if (!value) return;
      const el = find(attr, key);
      if (el) el.setAttribute("content", value);
    };
    set("name", "description", seo.description);
    set("property", "og:title", seo.title);
    set("property", "og:description", seo.description);
    set("property", "og:locale", seo.ogLocale);
    set("property", "og:image:alt", seo.ogImageAlt);
    set("name", "twitter:title", seo.title);
    set("name", "twitter:description", seo.description);
    set("name", "twitter:image:alt", seo.ogImageAlt);
    // Static localized pages: keep canonical / og:url / hreflang and JSON-LD
    // in sync when a visitor switches language manually. For any HTTP(S)
    // deployment also adopt the actual serving origin, so forks and custom
    // domains never inherit the build-time SITE_URL placeholder.
    const forced = window.__IMGRESIZER_LANG__;
    const liveOrigin = /^https?:$/.test(location.protocol) ? location.origin : null;
    if (forced || liveOrigin) {
      try {
        const canon = head.querySelector('link[rel="canonical"]');
        if (canon) {
          let u = new URL(canon.href);
          if (liveOrigin) u = new URL(u.pathname + u.search, liveOrigin);
          if (forced) {
            u.pathname = u.pathname.replace(/\/(en|es)\/$/, "/");
            if (lang === "en") u.pathname = u.pathname.replace(/\/$/, "/en/");
            else if (lang === "es") u.pathname = u.pathname.replace(/\/$/, "/es/");
          }
          canon.href = u.href;
          set("property", "og:url", u.href);
          for (const link of head.querySelectorAll('link[rel="alternate"][hreflang]')) {
            const hl = link.getAttribute("hreflang");
            if (hl === "x-default") link.href = new URL("/", u.origin).href;
            else if (hl === "zh-CN") link.href = new URL("/", u.origin).href;
            else if (hl === "en" || hl === "es") link.href = new URL("/" + hl + "/", u.origin).href;
          }
        }
        const ld = head.querySelector('script[type="application/ld+json"]');
        if (ld) {
          const data = JSON.parse(ld.textContent);
          data.inLanguage = lang;
          if (canon) data.url = canon.href;
          ld.textContent = JSON.stringify(data);
        }
      } catch (_) { /* best effort */ }
    }
  }

  function apply(root) {
    const scope = root || document;
    document.documentElement.lang = lang;
    const seo = window.__IMGRESIZER_SEO__ && window.__IMGRESIZER_SEO__[lang];
    document.title = (seo && seo.title) || t(document.title);
    applySeo();
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        const tag = p.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") return NodeFilter.FILTER_REJECT;
        if (!D[node.nodeValue.trim()]) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const raw = node.nodeValue;
      const key = raw.trim();
      const lead = raw.slice(0, raw.indexOf(key));
      const tail = raw.slice(raw.indexOf(key) + key.length);
      node.nodeValue = lead + t(key) + tail;
    }
    for (const el of scope.querySelectorAll("[title],[aria-label],[placeholder],[aria-pressed],[alt],[data-loading-label]")) {
      for (const attr of ATTRS) {
        if (!el.hasAttribute(attr)) continue;
        const value = el.getAttribute(attr);
        if (D[value]) el.setAttribute(attr, t(value));
      }
    }
  }

  window.I18N = {
    lang, t, apply, detect, supported: SUPPORTED,
    setLanguage(next) {
      const value = String(next || "auto").toLowerCase();
      try {
        if (value === "auto") localStorage.removeItem(LANG_KEY);
        else localStorage.setItem(LANG_KEY, SUPPORTED[value] || value);
      } catch (_) { /* ignore */ }
      const forced = window.__IMGRESIZER_LANG__;
      if (forced) {
        // Static /en/ /es/ builds are forced-language pages. AUTO must follow
        // navigator.language again (zh -> root, es -> /es/, otherwise /en/).
        const current = String(forced).toLowerCase() === "zh-cn" ? "" : String(forced).toLowerCase();
        const nav = String(navigator.language || navigator.userLanguage || "en").toLowerCase();
        const autoTarget = nav.startsWith("es") ? "es" : nav.startsWith("zh") ? "" : "en";
        const resolved = value === "auto" ? "" : (SUPPORTED[value] || value);
        const target = value === "auto" ? autoTarget : (resolved === "zh-CN" ? "" : resolved);
        if (target === current) return;
        const fileProto = location.protocol === "file:";
        const leaf = fileProto ? "/index.html" : "/";
        if (!current) location.href = target ? target + leaf : (fileProto ? "index.html" : "./");
        else location.href = target ? "../" + target + leaf : ".." + leaf;
        return;
      }
      // Standalone single file: a stale ?lang= would override localStorage on
      // the next load, so strip it when the user makes an explicit choice.
      const url = new URL(location.href);
      url.searchParams.delete("lang");
      location.href = url.toString();
    },
    markActive() {
      const seg = document.getElementById("langSeg");
      if (!seg) return;
      let explicit = "";
      try { explicit = localStorage.getItem(LANG_KEY) || ""; } catch (_) { /* ignore */ }
      try { explicit = new URLSearchParams(location.search).get("lang") || explicit; } catch (_) { /* ignore */ }
      if (window.__IMGRESIZER_LANG__) explicit = window.__IMGRESIZER_LANG__;
      const raw = String(explicit || "").toLowerCase();
      const active = !raw || raw === "auto" ? "auto" : (SUPPORTED[raw] || raw);
      for (const b of seg.querySelectorAll("button[data-lang]")) {
        const on = b.dataset.lang === active;
        b.classList.toggle("active", on);
        b.setAttribute("aria-pressed", on ? "true" : "false");
      }
    },
  };

  // Apply as soon as the dictionary is available at the end of <body>; do not
  // wait for app.js init or split-asset worker preloads. This runs before the
  // browser's first paint, and removes the early-boot hide class used when the
  // static HTML language differs from the resolved runtime language.
  function bootI18n() {
    try {
      apply(document);
      if (window.I18N && window.I18N.markActive) window.I18N.markActive();
    } catch (_) { /* i18n is best-effort */ }
    try { document.documentElement.classList.remove("i18n-boot"); } catch (_) { /* ignore */ }
  }
  if (document.body) bootI18n();
  else document.addEventListener("DOMContentLoaded", bootI18n, { once: true });
})();
