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
* [x] **EO Blob 统一存储（`dsh-storage`：对话持久化 + 7 天产物直链 `/artifacts/...`）**（commit `73e415b` → `afcb220`）
  * **共享配额**：总软上限 **300 MB**（无额外 280 MB 缓冲线），其中对话与工作区状态软上限 **200 MB**（单会话 8 MB、LRU 自动淘汰），产物区动态上限 **`300 MB - 对话已用`**（单文件上限 **23 MB**，全部统一 **7 天**自动过期、超限按最早创建时间 FIFO 淘汰）。
  * **跨设备对话同步**：前端固定单人工作区 `conversation_id = "dsh-admin-workspace"`；sidecar 启动时从 Blob 恢复 `$DSH_HOME`（`sessions/**/*.jsonl.zstd`、`storages/*.json`、`settings.yaml`），对话流式消息防抖 + 最大 30s 检查点 + 退出前 `flushSync` 增量同步回 Blob。
  * **沙箱产物持久化与大文件流式下载**：MCP 工具 `mcp__edgeone__publish_artifact` 支持沙箱 `curl PUT` 预签名直传（或兜底写入）；升级 `@edgeone/pages-blob` 至 `0.0.21`，主通道 Edge Function（`edge-functions/artifacts/`）通过原生 `ReadableStream` 零拷贝透传突破 1 MB `OverSize` 限制（`<= 512 KB` 保留字节 `Range`），备用通道 `/api/artifact` 由 `middleware.js` 自动注入 `makers-conversation-id` 请求头。20 MiB 二进制文件上传与下载均已线上实测通过。

* [x] **DSH 基座去耦合与「模型与存储」看板**（commit `2235133`）
  * **多模型与 `:think` 独占目录（`agents/_gateway-config.ts`、`_dsh-web-sidecar.ts`、`_gateway-proxy.ts`）**：按 `,` 拆分 `AI_GATEWAY_MODEL`、支持 `:think` 手动后缀（大小写不敏感）开启 `Off`/`High` 思考开关、非空时仅显示配置模型（不再混入 7 个 `MAKERS_MODELS`）、`settings.yaml` 失效默认模型自动迁移、支持 `AI_GATEWAY_NAME` 或网关域名自动映射展示名称。
  * **设置页「模型与存储」双卡片（`edge-functions/lib/artifacts-handler.js`、`scripts/prepare-dsh-web.mjs`）**：扩展纯 Edge Function 接口 `GET /artifacts/?format=json` 返回 `sessionsCount`/`stateCount` 与脱敏 `gateway` 摘要（不含 API Key）；将设置页重命名为「模型与存储 / Models & Storage」，同源直拉渲染网关/模型列表与 `dsh-storage`（300 MB 软配额）双色用量条及 `/artifacts/` 跳转入口（不做跨会话 Token 累计统计）。
* [x] **基座稳定性加固、个人化打磨与一键休眠沙箱**
  * **4 项底层稳定性修复**：`withManifestLock` + 上传后重读合并彻底消除 `manifest.json` 并发覆盖竞态；`syncDshHomeToBlob` 支持安全反向同步删除已移除的会话文件；注册 `SIGTERM` 退出前强制全量落盘并在回合结束事件（`turn/completed` 等）与 `prompt`/`selectModel`/`workspace.delete` 上缩短同步延迟；`publish_artifact` 扫描目录时自动跳过 0 字节空文件并记录在 `skippedEmptyFiles`。
  * **个人化体验优化**：移除腾讯/Makers 官方推广横幅与「联系我们」弹窗，顶栏精简为**「产物仓库 / 休眠沙箱 / 退出登录」**（支持亮暗主题与窄屏折叠）；将实测 CubeBox 沙箱环境档案与避坑点（Chromium 路径、`matplotlib` `.ttc` SC 字体提取、HTML/Docx→PDF）注入内置 `persona`，并支持 `DSH_EXTRA_PROMPT` 与 `DSH_DEFAULT_PERMISSION`；升级 `/artifacts/` 产物管理页（自定义弹窗/Toast、复制直链/复制下载、`DELETE /artifacts/?expired=1` 一键清理过期、退出登录入口）；登录接口失败默认增加 `600ms` 微延时防爆破。
  * **一键保存并休眠沙箱**：`POST /stop` 支持 `kill_sandbox: true`（同步会话与设置 → 停止 sidecar → `context.sandbox.kill()`）；`middleware.js` 为 `/stop` 自动补全 `makers-conversation-id` 并新增受鉴权保护的纯 Edge 休眠页 `/_auth/hibernated`（彻底断开前端 SSE 长连接，随时一键唤醒）。

---

## 四、已完成细节记录：DSH 基座去耦合与「模型与存储」看板（已实施并验证）

> 原则：在搭建顶栏工具箱外壳前，先完善个人 DSH 基座，彻底解除与 EdgeOne Makers 内置模型的强耦合，并提供零 Agent 消耗的存储可视化；**明确不做**历史全量 Token 累计统计，保持代理层与 Blob 写入极简。

### 任务 A：`AI_GATEWAY_MODEL` 逗号多模型独占列表 + `:think` 后缀 + 去 Makers 耦合
* [x] **涉及文件**：`agents/_gateway-config.ts`、`agents/_dsh-web-sidecar.ts`、`agents/_gateway-proxy.ts`、`tests/config.test.ts`、`tests/gateway-proxy.test.ts`
* **具体实现**：
  1. **多模型解析与去重**：按英文逗号 `,` 拆分 `AI_GATEWAY_MODEL`，去首尾空格、跳过空项、按真实模型 ID 去重。
  2. **可选 `:think` 后缀**：支持 `模型ID:think`（大小写不敏感）手动为任意自定义模型开启思考开关——剥离 `:think` 后缀作为真实透传 `id` / `name`，并写入 `reasoning: true`、`thinkingFormat: 'qwen'`、`reasoningEfforts: { off: null, high: 'high' }`；已知白名单模型（`Xing4.1-Preview`、`Xing4.0-29B-A4B`、`TeleChat3-438B-A24B`）即使不加 `:think` 仍自动开启思考开关。
  3. **独占列表逻辑**：当 `AI_GATEWAY_MODEL` 非空时，**仅注册环境变量里声明的模型**（第 1 个为默认模型），不再拼接硬编码的 7 个 `MAKERS_MODELS`；仅当 `AI_GATEWAY_MODEL` 留空时回退至原版 7 模型列表以保持兼容。
  4. **失效默认模型自动迁移**：`ensureMakersDefaultModelSettings()` 启动时校验从 Blob 恢复的 `settings.yaml` 中的 `agent-default-model.model`；若已不在当前允许模型列表中，自动重置为列表第 1 个模型，避免切换供应商后沿用旧模型报 `API key is invalid`。
  5. **去 Makers 耦合显示名称**：内部 provider id 保留 `edgeone-makers`（兼容 DSH 前端过滤），分组展示名 `displayName` 优先读取可选环境变量 `AI_GATEWAY_NAME`，未配置时按 `AI_GATEWAY_BASE_URL` 自动映射友好名称（如 `TeleAI`、`SiliconFlow`、`EdgeOne Makers` 或网关主机名）。
  6. **网关兜底同步**：`agents/_gateway-proxy.ts` 在请求未传 `model` 时的兜底默认值同步取 `AI_GATEWAY_MODEL` 的第 1 个模型（剥离 `:think` 后缀）。

### 任务 B：设置页「模型」改为「模型与存储」（仅展示两块实用信息）
* **明确不做**：不统计跨会话累计 Token，不侵入 `_gateway-proxy.ts` 解析 SSE `usage`，不额外写入 `token-usage.json`。
* [x] **后端数据扩展（`edge-functions/lib/artifacts-handler.js`）**：
  * 在已有纯 Edge Function 接口 `GET /artifacts/?format=json`（0 Agent 消耗、复用 Cookie 鉴权）返回中新增：
    * `sessionsCount`（`Object.keys(manifest.sessions).length`）与 `stateCount`（`Object.keys(manifest.state).length`）。
    * 脱敏 `gateway` 摘要对象：`{ displayName, baseUrlHost, configured: Boolean(AI_GATEWAY_BASE_URL && AI_GATEWAY_API_KEY), usingDefaultModels, models: [{ id, thinking }] }`（**严禁返回 `AI_GATEWAY_API_KEY`**）。
* [x] **前端 UI 替换（`scripts/prepare-dsh-web.mjs` 中的 `patchSettingsModelsBundle()`）**：
  * 目标插件：`@deepseek-ai/dsh-client-ui-settings-models/client.js`（已确认作用域内已有 `react` 与 `react_jsx_runtime`，英文/中文字典位于第 2461–2466 / 2559–2564 行）。
  * 导航与标题改名：英文 `nav` / `title` → `"Models & Storage"`，中文 `nav` / `title` → `"模型与存储"`。
  * `ModelsSection` 组件请求同源 `GET /artifacts/?format=json`（自动携带 `dsh_admin_session` Cookie）渲染两张原生风格卡片：
    1. **当前网关与模型配置**：展示当前供应商名、网关主机名、配置就绪状态标签，以及当前生效的模型列表（标注默认模型与是否启用 `Off / High` 思考开关）。
    2. **Blob 存储用量（`dsh-storage`）**：展示总用量双色进度条（`已用 / 300 MB`）、对话与状态占用（`已用 / 200 MB` + 已同步会话文件数）、产物区占用（`已用 / 动态上限` + 活跃 7 天产物数量），提供**「刷新」**按钮与**「管理产物 (`/artifacts/`)」**直达链接。
* [x] **配套单测更新**：
  * `tests/dsh-web.test.ts`：更新原 `makersProvided` 断言为「模型与存储」新断言。
  * `tests/artifacts-handler.test.ts` 与 `tests/config.test.ts` 与 `tests/gateway-proxy.test.ts`：补齐多模型/`:think`/失效模型迁移与 `/artifacts/?format=json` 扩展字段测试。

---

## 五、已集成的 4 个顶栏小工具

### 1. 云端无头浏览器 / 脏活沙箱（兼供本机 `agy` 远程调用）
* [x] **实际路由**：`agents/toolbox/sandbox.ts`（`/toolbox/sandbox`）
* **功能设计**：
  * Web 面板 + REST API（带 `Authorization: Bearer <ADMIN_PASSWORD>` 与 Admin Cookie 双模鉴权）。
  * 封装 `context.sandbox.commands.run`（Shell 执行）、Python 代码片段执行、Playwright（`/usr/bin/chromium`）网页渲染/截图/HTML 转 PDF。
  * 支持输入可复用的 `conversation_id`（调试态 `keepAlive: true`）及 `mode: "kill"` 手动销毁，以及**默认“一次性执行后立即 `kill()`”模式**。
* **额度与 Token 消耗**：**0 LLM Token**；仅消耗单次执行的几秒～十几秒 Agents + Sandbox 时长。

### 2. 网页抓取 & 轻度调研
* [x] **实际路由**：`agents/toolbox/scrape.ts`（`/toolbox/scrape`）
* **参考仓库**：`TencentEdgeOne/deep-research-agent` 中的 `agents/scrape.ts`
* **功能设计**：
  * **双模式分级抓取**：
    1. 静态页面优先走 Agent 原生 `fetch` + HTML→Markdown 提取（**0 Sandbox 消耗**）。
    2. 动态 JS 渲染页面按需拉起 Sandbox `/usr/bin/chromium` 提取 DOM 文本/Markdown/截图，抓完立刻 `kill()`。
  * **可选一键 AI 总结**：勾选后把抓取的正文直接送给 `AI_GATEWAY_BASE_URL`（关闭思考 `enable_thinking: false`）生成摘要与要点。

### 3. 多模态文件处理与转换
* [x] **实际路由**：`agents/toolbox/convert.ts`（`/toolbox/convert`）
* **参考仓库**：`TencentEdgeOne/multimodal-file-assistant-agent`、`TencentEdgeOne/csv-analyze-agent`
* **功能设计（全用已验证预装工具，0 LLM Token，用完立刻 `kill()`）**：
  * **文档/网页**：HTML / Markdown → 中文 PDF（Chromium `page.pdf()`）；Word `.docx` → 提取文本/转 HTML → PDF（`python-docx` + Chromium）；PDF 压缩（`gs`）、PDF 转 PNG（`pdftoppm`）、PDF 提文字（`pdftotext`）。
  * **表格/图表**：Excel（`.xlsx`）/ CSV → Markdown 表格预览 + `pandas` + `matplotlib`（通过 `fontTools` `TTCollection` 抽取 `NotoSansCJK-Regular.ttc` 简体中文字体）生成中文统计图。
  * **图片/轻音视频**：ImageMagick 格式互转与缩放（`webp` / `png` / `jpg` / `avif`）；FFmpeg 轻操作（视频抽帧、提取音轨 MP3/WAV、短视频转 GIF）。
  * **大文件上传直通**：`<= 3.5 MB` 走 Base64 内联，`> 3.5 MB ~ 23 MB` 走 EdgeOne Blob 预签名 `tmp-uploads/...` 临时直传并在转换完成后立即删除。

### 4. AI 内容检测小站（朱雀模型）
* [x] **实际路由**：`edge-functions/toolbox/zhuque.js`（`edge-functions/lib/zhuque-handler.js` → `/toolbox/zhuque`）
* **功能设计**：
  * 文本 AIGC 检测（调用 `${MAKERS_MODELS_BASE_URL || 'https://ai-gateway.edgeone.link/v1'}/providers/zhuque-text/classify`，展示人类/AI/疑似比例与句级标注）；图片检测提供腾讯朱雀官网直达入口（`https://matrix.tencent.com/ai-detect/`）。
  * **环境变量独立**：主对话走网关（`AI_GATEWAY_*`），朱雀走 `MAKERS_MODELS_API_KEY`（或请求头 `x-makers-models-key`）。
* **额度与 Token 消耗**：**0 Agents / 0 Sandbox 消耗**（Edge V8 执行），消耗 Makers 内置模型免费额度。

---

## 六、增强项进度

* [x] **顶栏外壳上线**：新增外层外壳 `shell.html`（构建同步至 `index.html` / `public/index.html`）+ `public/dsh.html` + `toolbox-ui/{sandbox,scrape,convert,zhuque}.html`，更新 `scripts/prepare-dsh-web.mjs`、`middleware.js`（HTML 登录保护与 `/toolbox/*` 会话隔离）及全套单测。
