# EdgeOne Makers 个人全能工作台改造 TODO

> 基于 `TencentEdgeOne/deepseek-harness` 底座，保留官方 DSH Web 主界面与远程沙箱工作区，逐步拼接个人实用小工具与远程 API 能力（控制面板、浏览器抓取、多模态文件转换、朱雀 AI 内容检测、对话持久化）。

---

## 一、总体架构与工程约束

* **底座与构建**：
  * Vite 静态构建（`outputDirectory: "dist"`），`nodeVersion: "24"`，`agents.framework: "openai-sdk"`（单一框架限制：新增能力不引入其它 Agent SDK，统一写成原生 TypeScript 函数 + 平台 `context`）。
  * 生产构建执行 `npm run build:makers`（含 `prune-agent-dependencies.mjs`），**新增后端路由尽量保持零重型 npm 依赖**，直接使用 Node 24 原生 `fetch` / `node:crypto` 与平台注入的 `context`。
* **路由划分**：
  * DSH 原生占用 `/api/*` 与 `/stop`。
  * 新增小工具接口统一放到 **`agents/toolbox/*`**、**`cloud-functions/toolbox/*`**、**`edge-functions/toolbox/*`**。
* **前端集成策略（零魔改 DSH 编译包）**：
  * 不魔改 `@deepseek-ai/dsh-web-frontend` 预编译包，不破坏 `scripts/prepare-dsh-web.mjs` 和 `tests/dsh-web.test.ts` 的断言。
  * 扩展顶栏时采用：**外壳页 `index.html`（顶部 40px 切换栏）+ 同源 `<iframe>` 挂载原版 `dsh.html`**，切到其他工具时用 `display: none` 隐藏 `iframe`，保持 DSH 当前对话与运行态不刷新丢失；4 个附加工具页面写成纯静态原生 HTML/JS 表单页（每页约 50–150 行）。

---

## 二、云端 Sandbox 实测环境档案（已验证）

* **硬件与系统**：
  * 腾讯云北京 CubeBox 微虚拟机，`Debian GNU/Linux 13 (trixie)`，`x86_64`。
  * **3 vCPU**（AMD EPYC 9K84）、**4.0 GiB RAM**（可用约 3.3 GiB）、根盘 `overlay2` 可用约 **949 MB**、**无 Swap**、外网直通（HTTP/HTTPS 出网正常）。
* **预装命令行工具（开箱即用）**：
  * 无头浏览器：`/usr/bin/chromium`、`/usr/local/bin/playwright`
  * 音视频与图像：`ffmpeg`、`ffprobe`、`magick`、`convert`
  * PDF 工具链：`gs`（Ghostscript）、`pdftoppm`、`pdftotext`
  * 运行时与构建：`node v24.22.3`、`npm`、`python 3.12.13`、`pip`、`go`、`java`/`javac`、`gcc`/`g++`、`make`、`git`、`curl`、`wget`、`jq`、`apt-get`/`sudo`
* **预装中文字体**：
  * `Noto Sans CJK SC` & `Noto Serif CJK SC`（常规 + 粗体），路径如 `/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc`。
* **预装 Python 库**：
  * 数据与办公：`pandas 2.2.3`、`numpy 1.26.4`、`scipy 1.13.1`、`openpyxl 3.1.5`、`python-docx 1.1.2`
  * 绘图与图像：`matplotlib 3.10.3`、`seaborn 0.13.2`、`plotly 6.0.1`、`pillow (PIL) 11.3.0`、`bokeh 3.7.3`、`kaleido 1.0.0`
  * 抓取与音频：`playwright`、`beautifulsoup4 4.13.4`、`httpx 0.28.1`、`librosa 0.11.0`
* **缺失工具 / 缺失库**：
  * CLI 缺失：`libreoffice`、`soffice`、`pandoc`、`wkhtmltopdf`、`uv`
  * Python 缺失：`pypdf`、`pdfplumber`、`reportlab`、`weasyprint`、`markdown`
* **开发必记避坑点**：
  1. **Playwright 路径**：默认路径不可用，**必须显式传 `executable_path="/usr/bin/chromium"`**。
  2. **`matplotlib` 中文**：直接写字体名或直接 `addfont` 集合字体 `.ttc` 可能只注册到第一个字面（`Noto Sans CJK JP`）甚至回退成 `DejaVu Sans` 出现豆腐块；**推荐用 `fontTools.ttLib.TTCollection` 从 `/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc` 提取 SC 字面（或 `FontProperties(fname=...)` 指定已提取的单体 TTF）**，确保中文标题/图例严格按简体字形渲染。
  3. **Sandbox 免费额度红线（防挂死烧光）**：
     * 免费版每月 `10 万 GB-s` 内存时长 + **`1.8 万 vCPU-s`** CPU 时间（按当前 3 vCPU 约合 **1.67 小时/月**，官方默认按 2 核约 **2.5 小时/月**）。
     * **一次性工具请求务必使用独立临时 `conversation_id`，任务返回前显式调用 `kill()` 销毁沙箱**，绝不让临时沙箱挂满默认 300s 超时。

---

## 三、已完成基建

* [x] **接入电信星辰 `Xing4.1-Preview` 并实现思考模式开关**（commit `ef3e53d`）
  * 侧边栏与右下角默认 `Xing4.1-Preview Off`（`Off` / `High` 切换），`agents/_gateway-proxy.ts` 自动转换 `chat_template_kwargs.enable_thinking` 并附带 `session-id` 前缀缓存头。
* [x] **iStoreOS OpenClash 直连规则修复**
  * `/etc/openclash/custom/openclash_custom_rules.list` 增加 `tencentags.com` 与 `edgeone.link` 直连规则，解决局域网访问 AGS 沙箱预览域名被误分流海外导致 `SSL_ERROR_SYSCALL` 问题。
* [x] **整站个人鉴权保护**
  * `middleware.js`（Edge V8 Web Crypto）+ `agents/_auth.ts`（Node 双重校验），通过 `ADMIN_PASSWORD` 与 `ADMIN_SESSION_SECRET` 控制访问；同时支持浏览器 HttpOnly Cookie 登录与 `Authorization: Bearer` 远程 API 调用（供 `agy` 使用）。
* [x] **EO Blob 统一存储（`dsh-storage`：对话持久化 + 7 天产物直链 `/artifacts/...`）**
  * **共享配额**：总软上限 **300 MB**（无额外 280 MB 缓冲线），其中对话与工作区状态软上限 **200 MB**（单会话 8 MB、LRU 自动淘汰），产物区动态上限 **`300 MB - 对话已用`**（单文件上限 **23 MB**，全部统一 **7 天**自动过期、超限按最早创建时间 FIFO 淘汰）。
  * **跨设备对话同步**：前端固定单人工作区 `conversation_id = "dsh-admin-workspace"`；sidecar 启动时从 Blob 恢复 `$DSH_HOME`（`sessions/**/*.jsonl.zstd`、`storages/*.json`、`settings.yaml`），对话流式消息防抖 + 最大 30s 检查点 + 退出前 `flushSync` 增量同步回 Blob。
  * **沙箱产物持久化**：MCP 工具 `mcp__edgeone__publish_artifact` 支持沙箱 `curl PUT` 预签名直传（或兜底写入），通过鉴权保护的 Edge Function（`edge-functions/artifacts/`）提供 `/artifacts/` 看板、目录入口页与字节 `Range` 断点播放/下载，彻底解决 300s 沙箱回收导致裂图与链接失效问题。

---

## 四、待集成的 4 个顶栏小工具（下一阶段开发）

### 1. 云端无头浏览器 / 脏活沙箱（兼供本机 `agy` 远程调用）
* **目标路由**：`agents/toolbox/sandbox.ts`
* **功能设计**：
  * Web 面板 + REST API（带 `Authorization: Bearer <ADMIN_PASSWORD>` 鉴权）。
  * 封装 `context.sandbox.commands.run`（Shell 执行）、Python 代码片段执行、Playwright（`/usr/bin/chromium`）网页渲染/截图/HTML 转 PDF。
  * 支持输入可复用的 `conversation_id`（调试态），以及**默认“一次性执行后立即 `kill()`”模式**。
* **额度与 Token 消耗**：**0 LLM Token**；仅消耗单次执行的几秒～十几秒 Agents + Sandbox 时长。

### 2. 网页抓取 & 轻度调研
* **目标路由**：`agents/toolbox/scrape.ts`
* **参考仓库**：`TencentEdgeOne/deep-research-agent` 中的 `agents/scrape.ts`
* **功能设计**：
  * **双模式分级抓取**：
    1. 静态页面优先走 Agent 原生 `fetch` + 正文提取（**0 Sandbox 消耗**）。
    2. 动态 JS 渲染页面按需拉起 Sandbox `/usr/bin/chromium` 提取 DOM 文本/Markdown/截图，抓完立刻 `kill()`。
  * **可选一键 AI 总结**：勾选后把抓取的正文直接送给 `AI_GATEWAY_BASE_URL`（电信 `Xing4.1-Preview` `enable_thinking: false`）生成摘要与要点。

### 3. 多模态文件处理与转换
* **目标路由**：`agents/toolbox/convert.ts`
* **参考仓库**：`TencentEdgeOne/multimodal-file-assistant-agent`、`TencentEdgeOne/csv-analyze-agent`
* **功能设计（全用已验证预装工具，0 LLM Token，用完立刻 `kill()`）**：
  * **文档/网页**：HTML / Markdown → 中文 PDF（Chromium `page.pdf()`）；Word `.docx` → 提取文本/转 HTML → PDF（`python-docx` + Chromium）；PDF 压缩（`gs /screen`）、PDF 转 PNG（`pdftoppm`）、PDF 提文字（`pdftotext`）。
  * **表格/图表**：Excel（`.xlsx`）/ CSV → Markdown 表格预览 + `pandas` + `matplotlib`（绑定 `NotoSansCJK-Regular.ttc`）生成中文统计图。
  * **图片/轻音视频**：ImageMagick 格式互转与缩放（如转 WebP 缩略图）；FFmpeg 轻操作（视频抽帧、提取音轨 MP3/WAV、`-c copy` 无损剪辑/换封装、短视频转 GIF）。
  * **体积限制注意**：Cloud Functions / Agents 请求体注意单文件上传上限（免费版一般 ≤ 6 MB）；大文件可通过分片或临时直传处理。

### 4. AI 内容检测小站（朱雀模型）
* **目标路由**：`edge-functions/toolbox/zhuque.js`（或 `cloud-functions/toolbox/zhuque.ts`）
* **功能设计**：
  * 文本 AIGC 检测（`@makers/zhuque-text`）与图片 AIGC 检测（`zhuque-img`）。
  * **环境变量独立**：主对话走电信网关（`AI_GATEWAY_*`），朱雀必须走 Makers Models 网关，因此需新增独立变量 `MAKERS_MODELS_API_KEY`（请求 `https://ai-gateway.edgeone.link/v1`）。
* **额度与 Token 消耗**：**0 Agents / 0 Sandbox 消耗**，消耗 Makers 内置模型每月 **50 万免费 Token**（次月重置）。

---

## 五、后续增强项（待确认后推进）

* [ ] **顶栏外壳上线**：编写外壳页 `index.html` + `dsh.html` + 4 个轻前端工具面板，修改 `scripts/prepare-dsh-web.mjs` 配合输出并同步更新 `tests/dsh-web.test.ts`。
