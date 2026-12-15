import { publishBufferArtifact, publishFilesFromSandboxDir, type PublishArtifactResult } from '../_artifacts.ts'
import { requireAdminAuth } from '../_auth.ts'
import type { BlobStoreLike } from '../_blob-store.ts'
import {
  callGatewaySummary,
  type DnsLookupAllFn,
  extractReadableMarkdownFromHtml,
  jsonResponse,
  killSandboxSafely,
  parseJsonBody,
  PLAYWRIGHT_SSRF_ROUTE_PY,
  resolveAndValidatePublicUrl,
  runSandboxCommandSafe,
  toolboxWorkDir,
} from '../_toolbox.ts'

const MAX_FETCH_HTML_BYTES = 2 * 1024 * 1024
const MAX_REDIRECT_HOPS = 5
const VALID_MODES = new Set(['auto', 'fetch', 'browser'])
const BINARY_CONTENT_TYPE_RE = /^(?:image|video|audio)\/|^application\/(?:pdf|zip|octet-stream|x-gzip|x-tar)/i

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(Math.round(n), min), max)
}

function buildReportMarkdown(title: string, finalUrl: string, description: string, markdown: string): string {
  return [
    `# ${title || finalUrl}`,
    '',
    `- URL: ${finalUrl}`,
    ...(description ? [`- 摘要: ${description}`] : []),
    '',
    markdown,
    '',
  ].join('\n')
}

async function readResponseTextCapped(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader?.()
  if (!reader) {
    const ab = await response.arrayBuffer()
    const view = new Uint8Array(ab)
    return new TextDecoder().decode(view.byteLength > maxBytes ? view.subarray(0, maxBytes) : view)
  }
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    while (received < maxBytes) {
      const { done, value } = await reader.read()
      if (done || !value) break
      const remain = maxBytes - received
      if (value.byteLength >= remain) {
        chunks.push(value.subarray(0, remain))
        received += remain
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      received += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(out)
}

function buildScrapeBrowserScript(url: string, screenshot: boolean, waitMs: number): string {
  return [
    'import json',
    'from urllib.parse import urljoin',
    'from playwright.sync_api import sync_playwright',
    PLAYWRIGHT_SSRF_ROUTE_PY,
    `TARGET_URL = ${JSON.stringify(url)}`,
    `NEED_SHOT = ${screenshot ? 'True' : 'False'}`,
    `WAIT_MS = ${String(waitMs)}`,
    'with sync_playwright() as p:',
    '    browser = p.chromium.launch(executable_path="/usr/bin/chromium", args=["--no-sandbox", "--disable-dev-shm-usage"])',
    '    page = browser.new_page(viewport={"width": 1280, "height": 900})',
    '    _install_ssrf_guard(page)',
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
  options?: { store?: BlobStoreLike; now?: number; dnsLookup?: DnsLookupAllFn },
): Promise<Response> {
  const denied = requireAdminAuth(context)
  if (denied) return denied

  const method = String(context?.request?.method || 'POST').toUpperCase()
  if (method === 'GET') {
    return jsonResponse({
      ok: true,
      tool: 'scrape',
      modes: ['auto', 'fetch', 'browser'],
      defaults: { mode: 'auto', screenshot: false, summarize: false, waitMs: 1500, saveArtifact: false },
    })
  }

  if (method !== 'POST') {
    return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405)
  }

  const body = parseJsonBody(context.request?.body)
  const urlCheck = await resolveAndValidatePublicUrl(body.url, options?.dnsLookup)
  if (!urlCheck.ok) {
    return jsonResponse({ ok: false, error: 'invalid_url', message: urlCheck.error }, 400)
  }
  const targetUrl = urlCheck.url.toString()

  const mode = String(body.mode || 'auto').trim().toLowerCase()
  if (!VALID_MODES.has(mode)) {
    return jsonResponse({ ok: false, error: 'invalid_mode', message: `Unsupported mode: ${mode}` }, 400)
  }

  const screenshot = body.screenshot === true
  const summarize = body.summarize === true
  const saveArtifact = body.saveArtifact === true
  const waitMs = clampInt(body.waitMs, 1500, 0, 10_000)
  const summaryPrompt = typeof body.summaryPrompt === 'string' ? body.summaryPrompt.trim() : undefined

  const startedAt = Date.now()
  let engine: 'fetch' | 'browser' = mode === 'browser' || (mode === 'auto' && screenshot) ? 'browser' : 'fetch'
  let title = ''
  let description = ''
  let markdown = ''
  let links: Array<{ text: string; url: string }> = []
  let finalUrl = targetUrl
  let httpStatus: number | undefined
  let fetchFallbackReason: string | undefined = mode === 'auto' && screenshot ? 'requested_screenshot' : undefined
  let sandboxUsed = false
  let sandboxKilled = false
  let artifact: PublishArtifactResult | undefined
  let publishError: string | undefined

  // Tier 1: static fetch + HTML->Markdown (0 sandbox cost)
  if (mode === 'fetch' || (mode === 'auto' && !screenshot)) {
    try {
      let hopUrl = targetUrl
      let response: Response | undefined
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
        const res = await fetch(hopUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          },
          signal: AbortSignal.timeout(15_000),
        })
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => {})
          const loc = res.headers.get('location')
          if (!loc) {
            response = res
            break
          }
          if (hop >= MAX_REDIRECT_HOPS) {
            throw new Error(`重定向次数超过 ${MAX_REDIRECT_HOPS} 次上限`)
          }
          const nextResolved = new URL(loc, hopUrl).toString()
          const nextCheck = await resolveAndValidatePublicUrl(nextResolved, options?.dnsLookup)
          if (!nextCheck.ok) {
            return jsonResponse({ ok: false, error: 'blocked_redirect', message: nextCheck.error }, 400)
          }
          hopUrl = nextCheck.url.toString()
          continue
        }
        response = res
        break
      }

      if (!response) {
        throw new Error('Empty HTTP response')
      }

      httpStatus = response.status
      finalUrl = response.url || hopUrl
      const finalCheck = await resolveAndValidatePublicUrl(finalUrl, options?.dnsLookup)
      if (!finalCheck.ok) {
        await response.body?.cancel().catch(() => {})
        return jsonResponse({ ok: false, error: 'blocked_redirect', message: finalCheck.error }, 400)
      }

      const ct = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
      if (ct && BINARY_CONTENT_TYPE_RE.test(ct)) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`不支持直接抓取二进制响应: ${ct}`)
      }

      const html = await readResponseTextCapped(response, MAX_FETCH_HTML_BYTES)
      const extracted = extractReadableMarkdownFromHtml(html, finalUrl)

      title = extracted.title
      description = extracted.description
      markdown = extracted.markdown
      links = extracted.links

      if (mode === 'auto') {
        if (!response.ok) {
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
        return jsonResponse({
          ok: false,
          engine: 'fetch',
          error: 'fetch_failed',
          message: fetchFallbackReason,
          durationMs: Date.now() - startedAt,
          sandboxUsed: false,
          sandboxKilled: false,
        }, 502)
      }
    }
  }

  // Tier 2: Playwright headless Chromium inside sandbox, immediately kill() after extraction
  const needsBrowser = mode === 'browser' || (mode === 'auto' && Boolean(fetchFallbackReason))
  if (needsBrowser) {
    if (!context?.sandbox?.commands || !context?.sandbox?.files) {
      if (!markdown) {
        return jsonResponse({
          ok: false,
          engine: 'browser',
          error: 'sandbox_unavailable',
          message: 'Sandbox runtime is unavailable for browser scraping',
          durationMs: Date.now() - startedAt,
          sandboxUsed: false,
          sandboxKilled: false,
        }, 502)
      }
    } else {
      engine = 'browser'
      sandboxUsed = true
      const workDir = toolboxWorkDir(context)
      let browserFailure: { status: number; payload: Record<string, unknown> } | null = null
      try {
        await context.sandbox.files.makeDir(workDir)
        const script = buildScrapeBrowserScript(targetUrl, screenshot, waitMs)
        await context.sandbox.files.write(`${workDir}/_scrape.py`, script)
        const res = await runSandboxCommandSafe(context.sandbox, 'python3 _scrape.py', { cwd: workDir, timeout: 90 })
        if (Number(res.exitCode) !== 0) {
          if (!markdown) {
            browserFailure = {
              status: 500,
              payload: {
                ok: false,
                engine: 'browser',
                error: 'browser_scrape_failed',
                message: String(res.stderr || res.stdout || 'Playwright scrape failed').slice(0, 800),
                durationMs: Date.now() - startedAt,
                sandboxUsed: true,
                sandboxKilled: false,
              },
            }
          } else {
            // Fall back gracefully to partial fetch markdown when browser failed.
            engine = 'fetch'
          }
        } else {
          const scraped = parseScrapeStdout(String(res.stdout || ''))
          if (scraped) {
            if (scraped.finalUrl) {
              const postCheck = await resolveAndValidatePublicUrl(scraped.finalUrl, options?.dnsLookup)
              if (!postCheck.ok) {
                if (!markdown) {
                  browserFailure = {
                    status: 400,
                    payload: { ok: false, error: 'blocked_redirect', message: postCheck.error, sandboxUsed: true, sandboxKilled: false },
                  }
                }
              } else {
                finalUrl = postCheck.url.toString()
              }
            }
            if (!browserFailure) {
              title = scraped.title || title
              description = scraped.description || description
              markdown = scraped.text.slice(0, 45_000) || markdown
              links = scraped.links.length > 0 ? scraped.links : links
            }
          }

          if (!browserFailure) {
            const publishTargets: string[] = []
            if (screenshot) publishTargets.push('screenshot.png')
            if (saveArtifact) {
              const reportMd = buildReportMarkdown(title, finalUrl, description, markdown)
              await context.sandbox.files.write(`${workDir}/report.md`, reportMd)
              publishTargets.push('report.md')
            }
            if (publishTargets.length > 0) {
              try {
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
              } catch (pubErr) {
                publishError = pubErr instanceof Error ? pubErr.message : String(pubErr)
              }
            }
          }
        }
      } catch (err) {
        if (!markdown) {
          browserFailure = {
            status: 500,
            payload: {
              ok: false,
              engine: 'browser',
              error: 'browser_scrape_error',
              message: err instanceof Error ? err.message : String(err),
              durationMs: Date.now() - startedAt,
              sandboxUsed: true,
              sandboxKilled: false,
            },
          }
        } else {
          engine = 'fetch'
          publishError = err instanceof Error ? err.message : String(err)
        }
      } finally {
        const k = await killSandboxSafely(context)
        sandboxKilled = k.killed
      }
      if (browserFailure) {
        browserFailure.payload.sandboxKilled = sandboxKilled
        return jsonResponse(browserFailure.payload, browserFailure.status)
      }
    }
  }

  if (saveArtifact && !artifact && !publishError && markdown.trim()) {
    try {
      const reportMd = buildReportMarkdown(title, finalUrl, description, markdown)
      artifact = await publishBufferArtifact(context, 'report.md', reportMd, {
        title: `网页抓取: ${String(title || finalUrl).slice(0, 80)}`,
        contentType: 'text/markdown; charset=utf-8',
        ...options,
      })
    } catch (pubErr) {
      publishError = pubErr instanceof Error ? pubErr.message : String(pubErr)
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

  return jsonResponse({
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
    ...(publishError ? { publishError } : {}),
    ...(summary ? { summary, summaryModel } : {}),
    ...(summaryError ? { summaryError } : {}),
  })
}

export async function onRequest(context: any): Promise<Response> {
  return handleScrapeRequest(context)
}
