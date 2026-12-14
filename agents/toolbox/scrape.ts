import { publishFilesFromSandboxDir, type PublishArtifactResult } from '../_artifacts.ts'
import { requireAdminAuth } from '../_auth.ts'
import type { BlobStoreLike } from '../_blob-store.ts'
import {
  callGatewaySummary,
  extractReadableMarkdownFromHtml,
  killSandboxSafely,
  parseJsonBody,
  runSandboxCommandSafe,
  toolboxWorkDir,
  validatePublicHttpUrl,
} from '../_toolbox.ts'

const MAX_FETCH_HTML_BYTES = 2 * 1024 * 1024
const VALID_MODES = new Set(['auto', 'fetch', 'browser'])

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(Math.round(n), min), max)
}

function buildScrapeBrowserScript(url: string, screenshot: boolean, waitMs: number): string {
  return [
    'import json',
    'from urllib.parse import urljoin',
    'from playwright.sync_api import sync_playwright',
    `TARGET_URL = ${JSON.stringify(url)}`,
    `NEED_SHOT = ${screenshot ? 'True' : 'False'}`,
    `WAIT_MS = ${String(waitMs)}`,
    'with sync_playwright() as p:',
    '    browser = p.chromium.launch(executable_path="/usr/bin/chromium", args=["--no-sandbox", "--disable-dev-shm-usage"])',
    '    page = browser.new_page(viewport={"width": 1280, "height": 900})',
    '    page.goto(TARGET_URL, wait_until="domcontentloaded", timeout=35000)',
    '    try:',
    '        page.wait_for_load_state("networkidle", timeout=5000)',
    '    except Exception:',
    '        pass',
    '    if WAIT_MS > 0:',
    '        page.wait_for_timeout(WAIT_MS)',
    '    data = page.evaluate(r"""() => {',
    '      const pick = document.querySelector("article") || document.querySelector("main") || document.body;',
    '      const title = (document.title || "").trim();',
    '      const descEl = document.querySelector("meta[name=description], meta[property=\'og:description\']");',
    '      const description = descEl ? (descEl.getAttribute("content") || "").trim() : "";',
    '      const clone = pick ? pick.cloneNode(true) : null;',
    '      if (clone) {',
    '        clone.querySelectorAll("script,style,noscript,svg").forEach(n => n.remove());',
    '      }',
    '      const text = clone ? (clone.innerText || "").trim() : "";',
    '      const links = [];',
    '      const seen = new Set();',
    '      for (const a of (pick || document).querySelectorAll("a[href]")) {',
    '        const href = a.href || "";',
    '        if (!/^https?:\\/\\//i.test(href) || seen.has(href)) continue;',
    '        seen.add(href);',
    '        links.push({ text: (a.innerText || "").trim().slice(0, 120) || href, url: href });',
    '        if (links.length >= 40) break;',
    '      }',
    '      return { title, description, text, links, finalUrl: location.href };',
    '    }""")',
    '    if NEED_SHOT:',
    '        page.screenshot(path="screenshot.png", full_page=True)',
    '    browser.close()',
    'print("__SCRAPE__:" + json.dumps(data, ensure_ascii=False))',
    '',
  ].join('\n')
}

function parseScrapeStdout(stdout: string): {
  title: string
  description: string
  text: string
  links: Array<{ text: string; url: string }>
  finalUrl: string
} | null {
  const lines = String(stdout || '').split('\n').reverse()
  for (const line of lines) {
    if (line.startsWith('__SCRAPE__:')) {
      try {
        const parsed = JSON.parse(line.slice('__SCRAPE__:'.length)) as Record<string, unknown>
        const rawLinks = Array.isArray(parsed.links) ? parsed.links : []
        const links = rawLinks
          .map(item => item as Record<string, unknown>)
          .filter(item => typeof item?.url === 'string')
          .map(item => ({
            text: typeof item.text === 'string' ? item.text : String(item.url),
            url: String(item.url),
          }))
        return {
          title: typeof parsed.title === 'string' ? parsed.title : '',
          description: typeof parsed.description === 'string' ? parsed.description : '',
          text: typeof parsed.text === 'string' ? parsed.text : '',
          links,
          finalUrl: typeof parsed.finalUrl === 'string' ? parsed.finalUrl : '',
        }
      } catch {
        return null
      }
    }
  }
  return null
}

export async function handleScrapeRequest(
  context: any,
  options?: { store?: BlobStoreLike; now?: number },
): Promise<Response> {
  const denied = requireAdminAuth(context)
  if (denied) return denied

  const method = String(context?.request?.method || 'POST').toUpperCase()
  if (method === 'GET') {
    return Response.json({
      ok: true,
      tool: 'scrape',
      modes: ['auto', 'fetch', 'browser'],
      defaults: { mode: 'auto', screenshot: false, summarize: false, waitMs: 1500, saveArtifact: false },
    }, {
      headers: { 'cache-control': 'no-store' },
    })
  }

  if (method !== 'POST') {
    return Response.json({ ok: false, error: 'method_not_allowed' }, { status: 405 })
  }

  const body = parseJsonBody(context.request?.body)
  const urlCheck = validatePublicHttpUrl(body.url)
  if (!urlCheck.ok) {
    return Response.json({ ok: false, error: 'invalid_url', message: urlCheck.error }, { status: 400 })
  }
  const targetUrl = urlCheck.url.toString()

  const mode = String(body.mode || 'auto').trim().toLowerCase()
  if (!VALID_MODES.has(mode)) {
    return Response.json({ ok: false, error: 'invalid_mode', message: `Unsupported mode: ${mode}` }, { status: 400 })
  }

  const screenshot = body.screenshot === true
  const summarize = body.summarize === true
  const saveArtifact = body.saveArtifact === true
  const waitMs = clampInt(body.waitMs, 1500, 0, 10_000)
  const summaryPrompt = typeof body.summaryPrompt === 'string' ? body.summaryPrompt.trim() : undefined

  const startedAt = Date.now()
  let engine: 'fetch' | 'browser' = mode === 'browser' ? 'browser' : 'fetch'
  let title = ''
  let description = ''
  let markdown = ''
  let links: Array<{ text: string; url: string }> = []
  let finalUrl = targetUrl
  let httpStatus: number | undefined
  let fetchFallbackReason: string | undefined
  let sandboxUsed = false
  let sandboxKilled = false
  let artifact: PublishArtifactResult | undefined

  // Tier 1: static fetch + HTML->Markdown (0 sandbox cost)
  if (mode === 'fetch' || mode === 'auto') {
    try {
      const response = await fetch(targetUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(15_000),
      })
      httpStatus = response.status
      finalUrl = response.url || targetUrl
      const finalCheck = validatePublicHttpUrl(finalUrl)
      if (!finalCheck.ok) {
        return Response.json({ ok: false, error: 'blocked_redirect', message: finalCheck.error }, { status: 400 })
      }
      const buf = new Uint8Array(await response.arrayBuffer())
      const clipped = buf.byteLength > MAX_FETCH_HTML_BYTES ? buf.subarray(0, MAX_FETCH_HTML_BYTES) : buf
      const html = new TextDecoder().decode(clipped)
      const extracted = extractReadableMarkdownFromHtml(html, finalUrl)

      title = extracted.title
      description = extracted.description
      markdown = extracted.markdown
      links = extracted.links

      if (mode === 'auto') {
        if (screenshot) {
          fetchFallbackReason = 'requested_screenshot'
        } else if (!response.ok) {
          fetchFallbackReason = `http_${String(response.status)}`
        } else if (extracted.looksLikeSpaShell) {
          fetchFallbackReason = 'spa_shell_detected'
        } else if (extracted.textLength < 300) {
          fetchFallbackReason = 'content_too_short'
        }
      }
    } catch (error) {
      fetchFallbackReason = error instanceof Error ? error.message : String(error)
      if (mode === 'fetch') {
        return Response.json({
          ok: false,
          engine: 'fetch',
          error: 'fetch_failed',
          message: fetchFallbackReason,
          durationMs: Date.now() - startedAt,
          sandboxUsed: false,
          sandboxKilled: false,
        }, { status: 502 })
      }
    }
  }

  // Tier 2: Playwright headless Chromium inside sandbox, immediately kill() after extraction
  const needsBrowser = mode === 'browser' || (mode === 'auto' && Boolean(fetchFallbackReason))
  if (needsBrowser) {
    if (!context?.sandbox?.commands || !context?.sandbox?.files) {
      if (!markdown) {
        return Response.json({
          ok: false,
          engine: 'browser',
          error: 'sandbox_unavailable',
          message: 'Sandbox runtime is unavailable for browser scraping',
          durationMs: Date.now() - startedAt,
          sandboxUsed: false,
          sandboxKilled: false,
        }, { status: 502 })
      }
    } else {
      engine = 'browser'
      sandboxUsed = true
      const workDir = toolboxWorkDir(context)
      try {
        await context.sandbox.files.makeDir(workDir)
        const script = buildScrapeBrowserScript(targetUrl, screenshot, waitMs)
        await context.sandbox.files.write(`${workDir}/_scrape.py`, script)
        const res = await runSandboxCommandSafe(context.sandbox, 'python3 _scrape.py', { cwd: workDir, timeout: 90 })
        if (Number(res.exitCode) !== 0) {
          if (!markdown) {
            return Response.json({
              ok: false,
              engine: 'browser',
              error: 'browser_scrape_failed',
              message: String(res.stderr || res.stdout || 'Playwright scrape failed').slice(0, 800),
              durationMs: Date.now() - startedAt,
              sandboxUsed: true,
              sandboxKilled: true,
            }, { status: 500 })
          }
          // Fall back gracefully to partial fetch markdown when browser failed.
          engine = 'fetch'
        } else {
          const scraped = parseScrapeStdout(String(res.stdout || ''))
          if (scraped) {
            title = scraped.title || title
            description = scraped.description || description
            markdown = scraped.text.slice(0, 45_000) || markdown
            links = scraped.links.length > 0 ? scraped.links : links
            finalUrl = scraped.finalUrl || finalUrl
          }

          const publishTargets: string[] = []
          if (screenshot) publishTargets.push('screenshot.png')
          if (saveArtifact) {
            const reportMd = [
              `# ${title || finalUrl}`,
              '',
              `- URL: ${finalUrl}`,
              ...(description ? [`- 摘要: ${description}`] : []),
              '',
              markdown,
              '',
            ].join('\n')
            await context.sandbox.files.write(`${workDir}/report.md`, reportMd)
            publishTargets.push('report.md')
          }
          if (publishTargets.length > 0) {
            artifact = await publishFilesFromSandboxDir(
              context,
              workDir,
              {
                paths: publishTargets,
                ...(screenshot && !saveArtifact ? { entry: 'screenshot.png' } : {}),
                title: `网页抓取: ${String(title || finalUrl).slice(0, 80)}`,
              },
              options,
            )
          }
        }
      } finally {
        const k = await killSandboxSafely(context)
        sandboxKilled = k.killed
      }
    }
  }

  let summary: string | undefined
  let summaryModel: string | undefined
  let summaryError: string | undefined
  if (summarize && markdown.trim()) {
    try {
      const ai = await callGatewaySummary(
        context,
        `${title ? `标题: ${title}\n` : ''}${description ? `描述: ${description}\n` : ''}URL: ${finalUrl}\n\n${markdown}`,
        summaryPrompt,
      )
      summary = ai.summary
      summaryModel = ai.model
    } catch (err) {
      summaryError = err instanceof Error ? err.message : String(err)
    }
  }

  return Response.json({
    ok: true,
    url: targetUrl,
    finalUrl,
    engine,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(fetchFallbackReason ? { fallbackReason: fetchFallbackReason } : {}),
    title,
    description,
    markdown,
    textLength: markdown.length,
    links,
    sandboxUsed,
    sandboxKilled,
    durationMs: Date.now() - startedAt,
    ...(artifact ? { artifact } : {}),
    ...(summary ? { summary, summaryModel } : {}),
    ...(summaryError ? { summaryError } : {}),
  }, {
    headers: { 'cache-control': 'no-store' },
  })
}

export async function onRequest(context: any): Promise<Response> {
  return handleScrapeRequest(context)
}
