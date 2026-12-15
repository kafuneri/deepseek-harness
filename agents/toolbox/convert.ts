import { publishFilesFromSandboxDir, type PublishArtifactResult } from '../_artifacts.ts'
import { requireAdminAuth } from '../_auth.ts'
import { SINGLE_ARTIFACT_FILE_MAX_BYTES, type BlobStoreLike } from '../_blob-store.ts'
import {
  createTempBlobUpload,
  deleteTempBlobQuietly,
  jsonResponse,
  killSandboxSafely,
  parseJsonBody,
  PLAYWRIGHT_SSRF_ROUTE_PY,
  readAndDeleteTempBlob,
  runSandboxCommandSafe,
  sanitizeFilename,
  shellQuote,
  toolboxConversationId,
  toolboxWorkDir,
  wrapHtmlIfFragment,
  writeBinaryToSandbox,
} from '../_toolbox.ts'

const MAX_OOXML_UNCOMPRESSED_BYTES = 100 * 1024 * 1024

const VALID_ACTIONS = new Set([
  'presign-upload',
  'html_to_pdf',
  'md_to_pdf',
  'docx_to_pdf',
  'pdf_compress',
  'pdf_to_images',
  'pdf_to_text',
  'table_analyze',
  'image_convert',
  'media_extract_audio',
  'video_to_gif',
  'video_frame',
])

const TEXT_INPUT_ACTIONS = new Set(['html_to_pdf', 'md_to_pdf', 'table_analyze'])
const GS_SETTINGS = new Set(['screen', 'ebook', 'printer'])
const IMAGE_FORMATS = new Set(['webp', 'png', 'jpg', 'avif'])
const AUDIO_FORMATS = new Set(['mp3', 'wav'])

function clampNum(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(n, min), max)
}

function defaultInputNameForAction(action: string, filename: unknown): string {
  if (typeof filename === 'string' && filename.trim()) {
    return sanitizeFilename(filename, 'input.bin')
  }
  switch (action) {
    case 'html_to_pdf': return 'input.html'
    case 'md_to_pdf': return 'input.md'
    case 'docx_to_pdf': return 'input.docx'
    case 'pdf_compress':
    case 'pdf_to_images':
    case 'pdf_to_text': return 'input.pdf'
    case 'table_analyze': return 'input.csv'
    case 'image_convert': return 'input.png'
    case 'media_extract_audio':
    case 'video_to_gif':
    case 'video_frame': return 'input.mp4'
    default: return 'input.bin'
  }
}

function safeInternalInputName(displayName: string): string {
  const dot = displayName.lastIndexOf('.')
  const ext = dot > 0 ? displayName.slice(dot).toLowerCase() : ''
  const cleanExt = /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '.bin'
  return `_input${cleanExt}`
}

function buildHtmlPdfScript(htmlFilename: string, landscape = false): string {
  return [
    'import os',
    'from playwright.sync_api import sync_playwright',
    PLAYWRIGHT_SSRF_ROUTE_PY,
    `HTML_PATH = os.path.abspath(${JSON.stringify(htmlFilename)})`,
    'HTML_URL = "file://" + HTML_PATH',
    `LANDSCAPE = ${landscape ? 'True' : 'False'}`,
    'with sync_playwright() as p:',
    '    browser = p.chromium.launch(executable_path="/usr/bin/chromium", args=["--no-sandbox", "--disable-dev-shm-usage"])',
    '    page = browser.new_page(viewport={"width": 1280, "height": 900})',
    '    _install_ssrf_guard(page, HTML_URL)',
    '    page.goto(HTML_URL, wait_until="load", timeout=30000)',
    '    page.emulate_media(media="print")',
    '    page.pdf(path="output.pdf", format="A4", landscape=LANDSCAPE, print_background=True, margin={"top": "16mm", "right": "14mm", "bottom": "16mm", "left": "14mm"})',
    '    browser.close()',
    '',
  ].join('\n')
}

function buildMarkdownToPdfScript(mdFilename: string): string {
  return [
    'import html, os, re',
    'from playwright.sync_api import sync_playwright',
    `MD_PATH = ${JSON.stringify(mdFilename)}`,
    'with open(MD_PATH, "r", encoding="utf-8", errors="replace") as f:',
    '    raw = f.read()',
    '',
    'def inline_fmt(s):',
    '    s = html.escape(s)',
    '    s = re.sub(r"`([^`]+)`", r"<code>\\1</code>", s)',
    '    s = re.sub(r"\\*\\*(.+?)\\*\\*", r"<strong>\\1</strong>", s)',
    '    s = re.sub(r"\\*(.+?)\\*", r"<em>\\1</em>", s)',
    '    s = re.sub(r"\\[([^\\]]+)\\]\\((https?://[^)]+)\\)", r"<a href=\\"\\2\\">\\1</a>", s)',
    '    return s',
    '',
    'def md_to_html(md_text):',
    '    lines = md_text.splitlines()',
    '    out = []',
    '    in_code = False',
    '    code_buf = []',
    '    in_list = None',
    '    in_table = False',
    '    for idx, line in enumerate(lines):',
    '        stripped = line.strip()',
    '        if stripped.startswith("```"):',
    '            if in_list: out.append(f"</{in_list}>"); in_list = None',
    '            if in_table: out.append("</tbody></table>"); in_table = False',
    '            if not in_code:',
    '                in_code = True',
    '                code_buf = []',
    '            else:',
    '                in_code = False',
    '                out.append("<pre><code>" + html.escape("\\n".join(code_buf)) + "</code></pre>")',
    '            continue',
    '        if in_code:',
    '            code_buf.append(line)',
    '            continue',
    '        if stripped.startswith("|") and "|" in stripped[1:]:',
    '            if in_list: out.append(f"</{in_list}>"); in_list = None',
    '            cells = [c.strip() for c in stripped.strip("|").split("|")]',
    '            if all(re.fullmatch(r":?-{2,}:?", c or "--") for c in cells):',
    '                continue',
    '            if not in_table:',
    '                next_line = lines[idx + 1].strip() if idx + 1 < len(lines) else ""',
    '                is_header = next_line.startswith("|") and "-" in next_line',
    '                out.append("<table>")',
    '                if is_header:',
    '                    out.append("<thead><tr>" + "".join(f"<th>{inline_fmt(c)}</th>" for c in cells) + "</tr></thead><tbody>")',
    '                else:',
    '                    out.append("<tbody><tr>" + "".join(f"<td>{inline_fmt(c)}</td>" for c in cells) + "</tr>")',
    '                in_table = True',
    '            else:',
    '                out.append("<tr>" + "".join(f"<td>{inline_fmt(c)}</td>" for c in cells) + "</tr>")',
    '            continue',
    '        if in_table:',
    '            out.append("</tbody></table>")',
    '            in_table = False',
    '        if not stripped:',
    '            if in_list: out.append(f"</{in_list}>"); in_list = None',
    '            continue',
    '        hm = re.match(r"^(#{1,6})\\s+(.*)$", stripped)',
    '        if hm:',
    '            if in_list: out.append(f"</{in_list}>"); in_list = None',
    '            lvl = len(hm.group(1))',
    '            out.append(f"<h{lvl}>{inline_fmt(hm.group(2))}</h{lvl}>")',
    '            continue',
    '        if re.fullmatch(r"[-*_]{3,}", stripped):',
    '            if in_list: out.append(f"</{in_list}>"); in_list = None',
    '            out.append("<hr />")',
    '            continue',
    '        if stripped.startswith("> "):',
    '            if in_list: out.append(f"</{in_list}>"); in_list = None',
    '            out.append(f"<blockquote>{inline_fmt(stripped[2:])}</blockquote>")',
    '            continue',
    '        ul = re.match(r"^[-*+]\\s+(.*)$", stripped)',
    '        if ul:',
    '            if in_list != "ul":',
    '                if in_list: out.append(f"</{in_list}>")',
    '                out.append("<ul>"); in_list = "ul"',
    '            out.append(f"<li>{inline_fmt(ul.group(1))}</li>")',
    '            continue',
    '        ol = re.match(r"^\\d+\\.\\s+(.*)$", stripped)',
    '        if ol:',
    '            if in_list != "ol":',
    '                if in_list: out.append(f"</{in_list}>")',
    '                out.append("<ol>"); in_list = "ol"',
    '            out.append(f"<li>{inline_fmt(ol.group(1))}</li>")',
    '            continue',
    '        if in_list: out.append(f"</{in_list}>"); in_list = None',
    '        out.append(f"<p>{inline_fmt(stripped)}</p>")',
    '    if in_code: out.append("<pre><code>" + html.escape("\\n".join(code_buf)) + "</code></pre>")',
    '    if in_list: out.append(f"</{in_list}>")',
    '    if in_table: out.append("</tbody></table>")',
    '    return "\\n".join(out)',
    '',
    'doc_html = """<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><style>',
    'body{font-family:"Noto Sans CJK SC","Noto Serif CJK SC",sans-serif;color:#181c25;font-size:13.5px;line-height:1.7;margin:0}',
    'h1,h2,h3,h4{color:#0f172a;margin:16px 0 8px;line-height:1.35} h1{font-size:22px;border-bottom:1px solid #e2e8f0;padding-bottom:6px}',
    'h2{font-size:18px} h3{font-size:15px} p{margin:6px 0}',
    'pre{background:#f6f8fa;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;overflow-x:auto;font-size:12px}',
    'code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#f1f5f9;padding:1px 4px;border-radius:4px}',
    'pre code{background:none;padding:0}',
    'blockquote{margin:8px 0;padding:4px 12px;border-left:3px solid #3b63f6;color:#475569;background:#f8fafc}',
    'table{border-collapse:collapse;width:100%;margin:10px 0;font-size:12.5px}',
    'th,td{border:1px solid #cbd5e1;padding:6px 10px;text-align:left} th{background:#f1f5f9;font-weight:600}',
    'ul,ol{margin:6px 0 8px;padding-left:22px} li{margin:2px 0}',
    'hr{border:none;border-top:1px solid #e2e8f0;margin:14px 0}',
    '</style></head><body>""" + md_to_html(raw) + "</body></html>"',
    'with open("rendered.html", "w", encoding="utf-8") as f:',
    '    f.write(doc_html)',
    PLAYWRIGHT_SSRF_ROUTE_PY,
    'HTML_URL = "file://" + os.path.abspath("rendered.html")',
    'with sync_playwright() as p:',
    '    browser = p.chromium.launch(executable_path="/usr/bin/chromium", args=["--no-sandbox", "--disable-dev-shm-usage"])',
    '    page = browser.new_page(viewport={"width": 1280, "height": 900})',
    '    _install_ssrf_guard(page, HTML_URL)',
    '    page.goto(HTML_URL, wait_until="load", timeout=30000)',
    '    page.emulate_media(media="print")',
    '    page.pdf(path="output.pdf", format="A4", print_background=True, margin={"top": "16mm", "right": "14mm", "bottom": "16mm", "left": "14mm"})',
    '    browser.close()',
    '',
  ].join('\n')
}

function buildDocxToPdfScript(docxFilename: string): string {
  return [
    'import html, json, os, zipfile',
    'from docx import Document',
    'from playwright.sync_api import sync_playwright',
    PLAYWRIGHT_SSRF_ROUTE_PY,
    `DOCX_PATH = ${JSON.stringify(docxFilename)}`,
    'with zipfile.ZipFile(DOCX_PATH, "r") as zf:',
    `    if sum(info.file_size for info in zf.infolist()) > ${String(MAX_OOXML_UNCOMPRESSED_BYTES)}:`,
    '        raise ValueError("DOCX uncompressed size exceeds 100 MB safety limit")',
    'doc = Document(DOCX_PATH)',
    'parts = []',
    'plain = []',
    'p_map = {id(p._element): p for p in doc.paragraphs}',
    't_map = {id(t._element): t for t in doc.tables}',
    'for child in doc.element.body.iterchildren():',
    '    cid = id(child)',
    '    if cid in p_map:',
    '        p = p_map[cid]',
    '        txt = (p.text or "").strip()',
    '        if not txt:',
    '            continue',
    '        plain.append(txt)',
    '        style = (p.style.name or "").lower() if p.style else ""',
    '        esc = html.escape(txt)',
    '        if style.startswith("heading 1") or style == "title": parts.append(f"<h1>{esc}</h1>")',
    '        elif style.startswith("heading 2"): parts.append(f"<h2>{esc}</h2>")',
    '        elif style.startswith("heading"): parts.append(f"<h3>{esc}</h3>")',
    '        else: parts.append(f"<p>{esc}</p>")',
    '    elif cid in t_map:',
    '        t = t_map[cid]',
    '        rows_html = []',
    '        for r_idx, row in enumerate(t.rows):',
    '            tag = "th" if r_idx == 0 else "td"',
    '            cells = [f"<{tag}>{html.escape((c.text or "").strip())}</{tag}>" for c in row.cells]',
    '            rows_html.append("<tr>" + "".join(cells) + "</tr>")',
    '            plain.append(" | ".join((c.text or "").strip() for c in row.cells))',
    '        if rows_html: parts.append("<table>" + "".join(rows_html) + "</table>")',
    'body_html = "\\n".join(parts) or "<p>(文档无可提取段落)</p>"',
    'full_html = """<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><style>',
    'body{font-family:"Noto Sans CJK SC","Noto Serif CJK SC",sans-serif;color:#181c25;font-size:13.5px;line-height:1.7}',
    'h1{font-size:20px;margin:14px 0 8px} h2{font-size:17px;margin:12px 0 6px} h3{font-size:14.5px;margin:10px 0 4px}',
    'p{margin:6px 0} table{border-collapse:collapse;width:100%;margin:10px 0;font-size:12px}',
    'th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:left} th{background:#f1f5f9}',
    '</style></head><body>""" + body_html + "</body></html>"',
    'with open("rendered.html", "w", encoding="utf-8") as f: f.write(full_html)',
    'HTML_URL = "file://" + os.path.abspath("rendered.html")',
    'with sync_playwright() as p:',
    '    browser = p.chromium.launch(executable_path="/usr/bin/chromium", args=["--no-sandbox", "--disable-dev-shm-usage"])',
    '    page = browser.new_page()',
    '    _install_ssrf_guard(page, HTML_URL)',
    '    page.goto(HTML_URL, wait_until="load", timeout=30000)',
    '    page.emulate_media(media="print")',
    '    page.pdf(path="output.pdf", format="A4", print_background=True, margin={"top": "16mm", "right": "14mm", "bottom": "16mm", "left": "14mm"})',
    '    browser.close()',
    'print("__DOCX__:" + json.dumps({"preview": "\\n".join(plain)[:6000]}, ensure_ascii=False))',
    '',
  ].join('\n')
}

function buildTableAnalyzeScript(tableFilename: string, displayFilename: string): string {
  return [
    'import json, math, os, zipfile',
    'import pandas as pd',
    'import matplotlib',
    'matplotlib.use("Agg")',
    'import matplotlib.pyplot as plt',
    'from matplotlib.font_manager import FontProperties',
    `INPUT_PATH = ${JSON.stringify(tableFilename)}`,
    `DISPLAY_NAME = ${JSON.stringify(displayFilename)}`,
    'ext = os.path.splitext(INPUT_PATH)[1].lower()',
    'if ext in (".xlsx", ".xlsm"):',
    '    with zipfile.ZipFile(INPUT_PATH, "r") as zf:',
    `        if sum(info.file_size for info in zf.infolist()) > ${String(MAX_OOXML_UNCOMPRESSED_BYTES)}:`,
    '            raise ValueError("Spreadsheet uncompressed size exceeds 100 MB safety limit")',
    '    df = pd.read_excel(INPUT_PATH)',
    'elif ext == ".tsv":',
    '    try: df = pd.read_csv(INPUT_PATH, sep="\\t", encoding="utf-8-sig")',
    '    except UnicodeDecodeError: df = pd.read_csv(INPUT_PATH, sep="\\t", encoding="gb18030")',
    'else:',
    '    try: df = pd.read_csv(INPUT_PATH, encoding="utf-8-sig")',
    '    except UnicodeDecodeError: df = pd.read_csv(INPUT_PATH, encoding="gb18030")',
    '',
    'def extract_sc_font():',
    '    try:',
    '        from fontTools.ttLib import TTCollection',
    '        ttc = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"',
    '        out_ttf = "/tmp/noto-sans-cjk-sc.ttf"',
    '        if os.path.exists(out_ttf): return FontProperties(fname=out_ttf)',
    '        if not os.path.exists(ttc): return None',
    '        col = TTCollection(ttc)',
    '        chosen = col.fonts[-1]',
    '        for f in col.fonts:',
    '            names = []',
    '            for rec in f["name"].names:',
    '                try: names.append(rec.toUnicode())',
    '                except Exception: pass',
    '            if "Noto Sans CJK SC" in " ".join(names):',
    '                chosen = f',
    '                break',
    '        chosen.save(out_ttf)',
    '        return FontProperties(fname=out_ttf)',
    '    except Exception:',
    '        return None',
    '',
    'font_prop = extract_sc_font()',
    'def safe_num(v):',
    '    try:',
    '        fv = float(v)',
    '        return fv if math.isfinite(fv) else None',
    '    except Exception:',
    '        return None',
    '',
    'def df_to_md(frame, limit=25):',
    '    head = frame.head(limit)',
    '    cols = [str(c) for c in head.columns]',
    '    if not cols: return "(空表)"',
    '    def esc(v): return str(v).replace("|", "\\\\|").replace("\\n", " ")[:80]',
    '    lines = ["| " + " | ".join(esc(c) for c in cols) + " |", "| " + " | ".join("---" for _ in cols) + " |"]',
    '    for _, row in head.iterrows():',
    '        lines.append("| " + " | ".join(esc("" if pd.isna(row[c]) else row[c]) for c in head.columns) + " |")',
    '    return "\\n".join(lines)',
    '',
    'rows_cnt, cols_cnt = int(df.shape[0]), int(df.shape[1])',
    'num_col_objs = list(df.select_dtypes(include=["number"]).columns)',
    'num_col_set = set(num_col_objs)',
    'cat_col_objs = [c for c in df.columns if c not in num_col_set]',
    'col_stats = []',
    'for c in df.columns[:20]:',
    '    s = df[c]',
    '    info = {"column": str(c), "dtype": str(s.dtype), "nonNull": int(s.notna().sum())}',
    '    if c in num_col_set and s.notna().sum() > 0:',
    '        mn, mx, avg = safe_num(s.min()), safe_num(s.max()), safe_num(s.mean())',
    '        if mn is not None: info["min"] = mn',
    '        if mx is not None: info["max"] = mx',
    '        if avg is not None: info["mean"] = round(avg, 4)',
    '    col_stats.append(info)',
    '',
    'fig, ax = plt.subplots(figsize=(8.2, 4.4), dpi=150)',
    'plotted = False',
    'if num_col_objs and rows_cnt > 0:',
    '    y_col = num_col_objs[0]',
    '    plot_df = df.dropna(subset=[y_col]).head(12)',
    '    pairs = [(str(lbl)[:18], safe_num(v)) for lbl, v in zip(plot_df[cat_col_objs[0]] if cat_col_objs else plot_df.index, plot_df[y_col])]',
    '    pairs = [(l, v) for l, v in pairs if v is not None]',
    '    if pairs:',
    '        labels = [l for l, _ in pairs]',
    '        vals = [v for _, v in pairs]',
    '        ax.bar(range(len(labels)), vals, color="#3b63f6", width=0.62)',
    '        ax.set_xticks(range(len(labels)))',
    '        ax.set_xticklabels(labels, rotation=28, ha="right", fontproperties=font_prop, fontsize=9)',
    '        ax.set_ylabel(str(y_col), fontproperties=font_prop)',
    '        ax.set_title(f"{y_col} 数据分布（前 {len(labels)} 条）", fontproperties=font_prop, fontsize=12)',
    '        plotted = True',
    'if not plotted:',
    '    cols_show = [str(c)[:18] for c in df.columns[:12]]',
    '    counts = [int(df[c].notna().sum()) for c in df.columns[:12]]',
    '    ax.bar(range(len(cols_show)), counts, color="#10b981", width=0.62)',
    '    ax.set_xticks(range(len(cols_show)))',
    '    ax.set_xticklabels(cols_show, rotation=28, ha="right", fontproperties=font_prop, fontsize=9)',
    '    ax.set_title("各字段非空记录数统计", fontproperties=font_prop, fontsize=12)',
    'ax.grid(axis="y", linestyle="--", alpha=0.35)',
    'fig.tight_layout()',
    'fig.savefig("chart.png", dpi=150)',
    'plt.close(fig)',
    '',
    'md_preview = df_to_md(df, 25)',
    'summary_lines = [f"# 表格分析报告 ({DISPLAY_NAME})", "", f"- 维度：{rows_cnt} 行 × {cols_cnt} 列", "", "## 数据预览（前 25 行）", "", md_preview, "", "## 字段统计", "", "```json", json.dumps(col_stats, ensure_ascii=False, indent=2, allow_nan=False), "```", ""]',
    'with open("summary.md", "w", encoding="utf-8") as f: f.write("\\n".join(summary_lines))',
    'print("__TABLE__:" + json.dumps({"rows": rows_cnt, "cols": cols_cnt, "markdownPreview": md_preview, "columns": col_stats}, ensure_ascii=False, allow_nan=False))',
    '',
  ].join('\n')
}

function parseTagJson(stdout: string, tag: string): Record<string, unknown> {
  const lines = String(stdout || '').split('\n').reverse()
  for (const line of lines) {
    if (line.startsWith(tag)) {
      try {
        return JSON.parse(line.slice(tag.length)) as Record<string, unknown>
      } catch {
        return {}
      }
    }
  }
  return {}
}

export async function handleConvertRequest(
  context: any,
  options?: { store?: BlobStoreLike; now?: number },
): Promise<Response> {
  const denied = requireAdminAuth(context)
  if (denied) return denied

  const method = String(context?.request?.method || 'POST').toUpperCase()
  if (method === 'GET') {
    return jsonResponse({
      ok: true,
      tool: 'convert',
      actions: [...VALID_ACTIONS].filter(a => a !== 'presign-upload'),
      maxInlineBase64Bytes: 4_500_000,
      maxFileBytes: SINGLE_ARTIFACT_FILE_MAX_BYTES,
      supportsPresignUpload: true,
    })
  }

  if (method !== 'POST') {
    return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405)
  }

  const body = parseJsonBody(context.request?.body)
  const action = String(body.action || '').trim().toLowerCase()
  if (!VALID_ACTIONS.has(action)) {
    return jsonResponse({ ok: false, error: 'invalid_action', message: `不支持的操作: ${action}` }, 400)
  }

  if (action === 'presign-upload') {
    const filename = typeof body.filename === 'string' ? body.filename : 'upload.bin'
    const contentType = typeof body.contentType === 'string' ? body.contentType : 'application/octet-stream'
    const bytes = Number(body.bytes)
    try {
      const signed = await createTempBlobUpload(context, filename, contentType, bytes, options)
      return jsonResponse({ ok: true, action, ...signed })
    } catch (err) {
      return jsonResponse({ ok: false, error: 'presign_failed', message: err instanceof Error ? err.message : String(err) }, 400)
    }
  }

  const textContent = typeof body.textContent === 'string' ? body.textContent : ''
  const contentBase64 = typeof body.contentBase64 === 'string' ? body.contentBase64 : ''
  const tempKey = typeof body.tempKey === 'string' ? body.tempKey.trim() : ''

  if (!textContent && !contentBase64 && !tempKey) {
    return jsonResponse({ ok: false, error: 'input_required', message: '请上传文件或输入待转换内容' }, 400)
  }
  if (textContent && !contentBase64 && !tempKey && !TEXT_INPUT_ACTIONS.has(action)) {
    return jsonResponse({ ok: false, error: 'binary_input_required', message: `操作 ${action} 需要上传文件` }, 400)
  }
  if (textContent && !contentBase64 && !tempKey && Buffer.byteLength(textContent, 'utf8') > SINGLE_ARTIFACT_FILE_MAX_BYTES) {
    return jsonResponse({ ok: false, error: 'payload_too_large', message: '输入文本超过 23 MB 单文件限制' }, 400)
  }

  if (!context?.sandbox?.commands || !context?.sandbox?.files) {
    if (tempKey) await deleteTempBlobQuietly(context, tempKey, options)
    return jsonResponse({ ok: false, error: 'sandbox_unavailable', message: 'Sandbox runtime is unavailable' }, 502)
  }

  const startedAt = Date.now()
  const conversationId = toolboxConversationId(context)
  const workDir = toolboxWorkDir(context)
  const inputName = defaultInputNameForAction(action, body.filename)
  const internalInput = safeInternalInputName(inputName)
  const opts = (body.options && typeof body.options === 'object' && !Array.isArray(body.options)
    ? body.options
    : {}) as Record<string, unknown>

  let tempCleanup: (() => Promise<void>) | undefined
  let inputBytes = 0
  let responseStatus = 500
  let responsePayload: Record<string, unknown> = { ok: false, action }

  try {
    let tempBuffer: Buffer | undefined
    if (tempKey) {
      const loaded = await readAndDeleteTempBlob(context, tempKey, options)
      tempCleanup = loaded.cleanup
      tempBuffer = loaded.bytes
    }

    await context.sandbox.files.makeDir(workDir)
    const remoteInputPath = `${workDir}/${internalInput}`

    if (tempBuffer) {
      inputBytes = await writeBinaryToSandbox(context.sandbox, remoteInputPath, tempBuffer)
    } else if (contentBase64) {
      inputBytes = await writeBinaryToSandbox(context.sandbox, remoteInputPath, contentBase64)
    } else {
      const finalText = action === 'html_to_pdf' ? wrapHtmlIfFragment(textContent) : textContent
      inputBytes = Buffer.byteLength(finalText, 'utf8')
      await context.sandbox.files.write(remoteInputPath, finalText)
    }

    let publishPaths: string[] = []
    let entryFile: string | undefined
    let title = `转换结果 (${action})`
    let extraMeta: Record<string, unknown> = {}

    if (action === 'html_to_pdf') {
      const landscape = opts.landscape === true
      await context.sandbox.files.write(`${workDir}/_html_pdf.py`, buildHtmlPdfScript(internalInput, landscape))
      const res = await runSandboxCommandSafe(context.sandbox, 'python3 _html_pdf.py', { cwd: workDir, timeout: 90 })
      if (Number(res.exitCode) !== 0) throw new Error(String(res.stderr || res.stdout || 'html_to_pdf failed'))
      publishPaths = ['output.pdf']
      entryFile = 'output.pdf'
      title = `HTML 转 PDF: ${inputName}`
    } else if (action === 'md_to_pdf') {
      await context.sandbox.files.write(`${workDir}/_md_pdf.py`, buildMarkdownToPdfScript(internalInput))
      const res = await runSandboxCommandSafe(context.sandbox, 'python3 _md_pdf.py', { cwd: workDir, timeout: 90 })
      if (Number(res.exitCode) !== 0) throw new Error(String(res.stderr || res.stdout || 'md_to_pdf failed'))
      publishPaths = ['output.pdf']
      entryFile = 'output.pdf'
      title = `Markdown 转 PDF: ${inputName}`
    } else if (action === 'docx_to_pdf') {
      await context.sandbox.files.write(`${workDir}/_docx_pdf.py`, buildDocxToPdfScript(internalInput))
      const res = await runSandboxCommandSafe(context.sandbox, 'python3 _docx_pdf.py', { cwd: workDir, timeout: 90 })
      if (Number(res.exitCode) !== 0) throw new Error(String(res.stderr || res.stdout || 'docx_to_pdf failed'))
      const parsed = parseTagJson(String(res.stdout || ''), '__DOCX__:')
      if (typeof parsed.preview === 'string') extraMeta.textPreview = parsed.preview
      publishPaths = ['output.pdf']
      entryFile = 'output.pdf'
      title = `Word 转 PDF: ${inputName}`
    } else if (action === 'pdf_compress') {
      const quality = GS_SETTINGS.has(String(opts.quality || '')) ? String(opts.quality) : 'ebook'
      const cmd = `gs -dSAFER -sDEVICE=pdfwrite -dCompatibilityLevel=1.4 -dPDFSETTINGS=/${quality} -dNOPAUSE -dQUIET -dBATCH -sOutputFile=compressed.pdf ${shellQuote(`./${internalInput}`)} && stat -c%s compressed.pdf`
      const res = await runSandboxCommandSafe(context.sandbox, cmd, { cwd: workDir, timeout: 120 })
      if (Number(res.exitCode) !== 0) throw new Error(String(res.stderr || res.stdout || 'gs compress failed'))
      const outBytes = Number.parseInt(String(res.stdout || '').trim().split('\n').pop() || '0', 10)
      const savedPct = inputBytes > 0 && outBytes > 0 ? Number((((inputBytes - outBytes) / inputBytes) * 100).toFixed(1)) : 0
      extraMeta = { originalBytes: inputBytes, compressedBytes: outBytes, savedPercent: savedPct, quality }
      publishPaths = ['compressed.pdf']
      entryFile = 'compressed.pdf'
      title = `PDF 压缩 (${quality}): ${inputName}`
    } else if (action === 'pdf_to_images') {
      const dpi = Math.round(clampNum(opts.dpi, 150, 72, 300))
      const maxPages = Math.round(clampNum(opts.maxPages, 20, 1, 20))
      const cmd = `rm -rf pages && mkdir -p pages && pdftoppm -png -r ${String(dpi)} -f 1 -l ${String(maxPages)} ${shellQuote(`./${internalInput}`)} pages/page && ls -1 pages | wc -l`
      const res = await runSandboxCommandSafe(context.sandbox, cmd, { cwd: workDir, timeout: 120 })
      if (Number(res.exitCode) !== 0) throw new Error(String(res.stderr || res.stdout || 'pdftoppm failed'))
      const pageCount = Number.parseInt(String(res.stdout || '').trim().split('\n').pop() || '0', 10)
      extraMeta = { dpi, pageCount }
      publishPaths = ['pages']
      title = `PDF 转图片 (${String(pageCount)} 页): ${inputName}`
    } else if (action === 'pdf_to_text') {
      const readPy = [
        'import json',
        'with open("extracted.txt", "r", encoding="utf-8", errors="replace") as f:',
        '    txt = f.read()',
        'print("__TXT__:" + json.dumps({"textPreview": txt[:15000], "textChars": len(txt)}, ensure_ascii=False))',
      ].join('\n')
      await context.sandbox.files.write(`${workDir}/_read_txt.py`, readPy)
      const cmd = `pdftotext -layout ${shellQuote(`./${internalInput}`)} extracted.txt && python3 _read_txt.py`
      const res = await runSandboxCommandSafe(context.sandbox, cmd, { cwd: workDir, timeout: 60 })
      if (Number(res.exitCode) !== 0) throw new Error(String(res.stderr || res.stdout || 'pdftotext failed'))
      const parsedTxt = parseTagJson(String(res.stdout || ''), '__TXT__:')
      const extractedText = typeof parsedTxt.textPreview === 'string' ? parsedTxt.textPreview : String(res.stdout || '')
      const totalChars = typeof parsedTxt.textChars === 'number' ? parsedTxt.textChars : extractedText.length
      extraMeta = { textPreview: extractedText, textChars: totalChars }
      if (extractedText.trim().length > 0) {
        publishPaths = ['extracted.txt']
        entryFile = 'extracted.txt'
      } else {
        extraMeta.note = 'PDF 中未提取到可选中文本（可能是纯扫描图片 PDF，请尝试「PDF 转图片」）。'
      }
      title = `PDF 文本提取: ${inputName}`
    } else if (action === 'table_analyze') {
      await context.sandbox.files.write(`${workDir}/_table.py`, buildTableAnalyzeScript(internalInput, inputName))
      const res = await runSandboxCommandSafe(context.sandbox, 'python3 _table.py', { cwd: workDir, timeout: 120 })
      if (Number(res.exitCode) !== 0) throw new Error(String(res.stderr || res.stdout || 'table_analyze failed'))
      extraMeta = parseTagJson(String(res.stdout || ''), '__TABLE__:')
      publishPaths = ['chart.png', 'summary.md']
      entryFile = 'chart.png'
      title = `表格分析与可视化: ${inputName}`
    } else if (action === 'image_convert') {
      const format = IMAGE_FORMATS.has(String(opts.format || '').toLowerCase()) ? String(opts.format).toLowerCase() : 'webp'
      const quality = Math.round(clampNum(opts.quality, 82, 10, 100))
      const maxWidth = opts.maxWidth ? Math.round(clampNum(opts.maxWidth, 0, 32, 4096)) : 0
      const outName = `output.${format}`
      const resizeFlag = maxWidth > 0 ? `-resize ${shellQuote(`${String(maxWidth)}x>`)}` : ''
      const cmd = `magick -limit memory 256MiB -limit map 512MiB -limit disk 512MiB -limit width 16000 -limit height 16000 ${shellQuote(`./${internalInput}`)} -auto-orient ${resizeFlag} -quality ${String(quality)} ${shellQuote(outName)} && magick identify -format '%wx%h %b' ${shellQuote(outName)}`
      const res = await runSandboxCommandSafe(context.sandbox, cmd, { cwd: workDir, timeout: 90 })
      if (Number(res.exitCode) !== 0) throw new Error(String(res.stderr || res.stdout || 'ImageMagick failed'))
      extraMeta = { format, quality, ...(maxWidth > 0 ? { maxWidth } : {}), identify: String(res.stdout || '').trim() }
      publishPaths = [outName]
      entryFile = outName
      title = `图片转 ${format.toUpperCase()}: ${inputName}`
    } else if (action === 'media_extract_audio') {
      const format = AUDIO_FORMATS.has(String(opts.format || '').toLowerCase()) ? String(opts.format).toLowerCase() : 'mp3'
      const bitrate = Math.round(clampNum(opts.bitrateKbps, 128, 64, 320))
      const outName = `output.${format}`
      const codecArgs = format === 'wav' ? '-acodec pcm_s16le -ar 44100' : `-acodec libmp3lame -b:a ${String(bitrate)}k`
      const cmd = `ffmpeg -y -i ${shellQuote(`./${internalInput}`)} -vn ${codecArgs} ${shellQuote(outName)} -loglevel error && ffprobe -v error -show_entries format=duration,bit_rate -of json ${shellQuote(outName)}`
      const res = await runSandboxCommandSafe(context.sandbox, cmd, { cwd: workDir, timeout: 150 })
      if (Number(res.exitCode) !== 0) throw new Error(String(res.stderr || res.stdout || 'ffmpeg audio extraction failed'))
      extraMeta = { format, probe: String(res.stdout || '').trim() }
      publishPaths = [outName]
      entryFile = outName
      title = `音轨提取 (${format.toUpperCase()}): ${inputName}`
    } else if (action === 'video_to_gif') {
      const startSec = clampNum(opts.startSec, 0, 0, 3600)
      const durationSec = clampNum(opts.durationSec, 6, 1, 20)
      const fps = Math.round(clampNum(opts.fps, 10, 5, 15))
      const width = Math.round(clampNum(opts.width, 480, 240, 720))
      const cmd = `ffmpeg -y -ss ${String(startSec)} -t ${String(durationSec)} -i ${shellQuote(`./${internalInput}`)} -vf ${shellQuote(`fps=${fps},scale=${width}:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`)} output.gif -loglevel error`
      const res = await runSandboxCommandSafe(context.sandbox, cmd, { cwd: workDir, timeout: 150 })
      if (Number(res.exitCode) !== 0) throw new Error(String(res.stderr || res.stdout || 'ffmpeg video_to_gif failed'))
      extraMeta = { startSec, durationSec, fps, width }
      publishPaths = ['output.gif']
      entryFile = 'output.gif'
      title = `视频转 GIF: ${inputName}`
    } else if (action === 'video_frame') {
      const timeSec = clampNum(opts.timeSec, 1, 0, 36000)
      const cmd = `rm -f frame.png; ffmpeg -y -ss ${String(timeSec)} -i ${shellQuote(`./${internalInput}`)} -vframes 1 frame.png -loglevel error || true; [ -s frame.png ] || ffmpeg -y -i ${shellQuote(`./${internalInput}`)} -vframes 1 frame.png -loglevel error`
      const res = await runSandboxCommandSafe(context.sandbox, cmd, { cwd: workDir, timeout: 90 })
      if (Number(res.exitCode) !== 0) throw new Error(String(res.stderr || res.stdout || 'ffmpeg video_frame failed'))
      extraMeta = { timeSec }
      publishPaths = ['frame.png']
      entryFile = 'frame.png'
      title = `视频抽帧: ${inputName}`
    }

    let artifact: PublishArtifactResult | undefined
    if (publishPaths.length > 0) {
      artifact = await publishFilesFromSandboxDir(
        context,
        workDir,
        {
          paths: publishPaths,
          ...(entryFile ? { entry: entryFile } : {}),
          title,
        },
        options,
      )
    }

    responseStatus = 200
    responsePayload = {
      ok: true,
      action,
      conversationId,
      inputFilename: inputName,
      inputBytes,
      durationMs: Date.now() - startedAt,
      sandboxKilled: true,
      ...extraMeta,
      ...(artifact ? { artifact } : {}),
    }
  } catch (error) {
    responseStatus = 500
    responsePayload = {
      ok: false,
      action,
      error: 'convert_failed',
      message: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt,
      sandboxKilled: true,
    }
  } finally {
    if (tempCleanup) await tempCleanup()
    else if (tempKey) await deleteTempBlobQuietly(context, tempKey, options)
    const killRes = await killSandboxSafely(context)
    responsePayload.sandboxKilled = killRes.killed
    if (killRes.error) responsePayload.killError = killRes.error
  }

  return jsonResponse(responsePayload, responseStatus)
}

export async function onRequest(context: any): Promise<Response> {
  return handleConvertRequest(context)
}
