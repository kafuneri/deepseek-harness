import { publishFilesFromSandboxDir, type PublishArtifactResult } from '../_artifacts.ts'
import { requireAdminAuth } from '../_auth.ts'
import type { BlobStoreLike } from '../_blob-store.ts'
import {
  jsonResponse,
  killSandboxSafely,
  parseJsonBody,
  PLAYWRIGHT_SSRF_ROUTE_PY,
  resolveAndValidatePublicUrl,
  runSandboxCommandSafe,
  shellQuote,
  toolboxConversationId,
  toolboxWorkDir,
  wrapHtmlIfFragment,
} from '../_toolbox.ts'

const VALID_MODES = new Set(['shell', 'python', 'screenshot', 'html_to_pdf', 'kill'])

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(Math.round(n), min), max)
}

function buildPlaywrightScreenshotScript(params: {
  url: string
  fullPage: boolean
  viewportWidth: number
  viewportHeight: number
  waitMs: number
}): string {
  return [
    'import json',
    'from playwright.sync_api import sync_playwright',
    PLAYWRIGHT_SSRF_ROUTE_PY,
    `TARGET_URL = ${JSON.stringify(params.url)}`,
    `FULL_PAGE = ${params.fullPage ? 'True' : 'False'}`,
    `VIEW_W = ${String(params.viewportWidth)}`,
    `VIEW_H = ${String(params.viewportHeight)}`,
    `WAIT_MS = ${String(params.waitMs)}`,
    'with sync_playwright() as p:',
    '    browser = p.chromium.launch(executable_path="/usr/bin/chromium", args=["--no-sandbox", "--disable-dev-shm-usage"])',
    '    page = browser.new_page(viewport={"width": VIEW_W, "height": VIEW_H})',
    '    _install_ssrf_guard(page)',
    '    page.goto(TARGET_URL, wait_until="domcontentloaded", timeout=35000)',
    '    try:',
    '        page.wait_for_load_state("networkidle", timeout=5000)',
    '    except Exception:',
    '        pass',
    '    if WAIT_MS > 0:',
    '        page.wait_for_timeout(WAIT_MS)',
    '    title = page.title() or ""',
    '    final_url = page.url',
    '    page.screenshot(path="screenshot.png", full_page=FULL_PAGE)',
    '    browser.close()',
    'print("__RESULT__:" + json.dumps({"title": title, "finalUrl": final_url}, ensure_ascii=False))',
    '',
  ].join('\n')
}

function buildPlaywrightPdfScript(params: {
  url: string
  waitMs: number
  landscape: boolean
}): string {
  return [
    'import json',
    'from playwright.sync_api import sync_playwright',
    PLAYWRIGHT_SSRF_ROUTE_PY,
    `TARGET_URL = ${JSON.stringify(params.url)}`,
    `WAIT_MS = ${String(params.waitMs)}`,
    `LANDSCAPE = ${params.landscape ? 'True' : 'False'}`,
    'with sync_playwright() as p:',
    '    browser = p.chromium.launch(executable_path="/usr/bin/chromium", args=["--no-sandbox", "--disable-dev-shm-usage"])',
    '    page = browser.new_page(viewport={"width": 1280, "height": 900})',
    '    _install_ssrf_guard(page, TARGET_URL if TARGET_URL.startswith("file://") else None)',
    '    page.goto(TARGET_URL, wait_until="domcontentloaded", timeout=35000)',
    '    try:',
    '        page.wait_for_load_state("networkidle", timeout=5000)',
    '    except Exception:',
    '        pass',
    '    if WAIT_MS > 0:',
    '        page.wait_for_timeout(WAIT_MS)',
    '    title = page.title() or ""',
    '    page.emulate_media(media="print")',
    '    page.pdf(path="output.pdf", format="A4", landscape=LANDSCAPE, print_background=True, margin={"top": "16mm", "right": "14mm", "bottom": "16mm", "left": "14mm"})',
    '    browser.close()',
    'print("__RESULT__:" + json.dumps({"title": title}, ensure_ascii=False))',
    '',
  ].join('\n')
}

function extractResultJson(stdout: string): Record<string, unknown> {
  const lines = String(stdout || '').split('\n').reverse()
  for (const line of lines) {
    if (line.startsWith('__RESULT__:')) {
      try {
        return JSON.parse(line.slice('__RESULT__:'.length)) as Record<string, unknown>
      } catch {
        return {}
      }
    }
  }
  return {}
}

export async function handleSandboxRequest(
  context: any,
  options?: { store?: BlobStoreLike; now?: number },
): Promise<Response> {
  const denied = requireAdminAuth(context)
  if (denied) return denied

  const method = String(context?.request?.method || 'POST').toUpperCase()
  if (method === 'GET') {
    return jsonResponse({
      ok: true,
      tool: 'sandbox',
      modes: ['shell', 'python', 'screenshot', 'html_to_pdf', 'kill'],
      defaults: {
        timeout: 60,
        keepAlive: false,
        viewportWidth: 1280,
        viewportHeight: 800,
        fullPage: true,
      },
      authNote: 'Supports Cookie session or Authorization: Bearer <ADMIN_PASSWORD>. One-shot runs call sandbox.kill() automatically unless keepAlive is true.',
    })
  }

  if (method !== 'POST') {
    return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405)
  }

  const body = parseJsonBody(context.request?.body)
  const mode = String(body.mode || 'shell').trim().toLowerCase()
  if (!VALID_MODES.has(mode)) {
    return jsonResponse({ ok: false, error: 'invalid_mode', message: `Unsupported mode: ${mode}` }, 400)
  }

  const keepAlive = body.keepAlive === true || body.keep_alive === true
  const timeout = clampInt(body.timeout, 60, 1, 240)
  const conversationId = toolboxConversationId(context)
  const workDir = toolboxWorkDir(context)

  if (mode === 'kill') {
    const killed = await killSandboxSafely(context)
    return jsonResponse({
      ok: true,
      mode: 'kill',
      conversationId,
      sandboxKilled: killed.killed,
      ...(killed.error ? { killError: killed.error } : {}),
    })
  }

  let validatedUrl = ''
  if (mode === 'screenshot') {
    const check = await resolveAndValidatePublicUrl(body.url)
    if (!check.ok) {
      return jsonResponse({ ok: false, error: 'invalid_url', message: check.error }, 400)
    }
    validatedUrl = check.url.toString()
  } else if (mode === 'html_to_pdf') {
    const rawHtml = typeof body.html === 'string' ? body.html.trim() : ''
    if (!rawHtml) {
      const check = await resolveAndValidatePublicUrl(body.url)
      if (!check.ok) {
        return jsonResponse({ ok: false, error: 'invalid_input', message: '请提供 html 内容或有效的公开 URL' }, 400)
      }
      validatedUrl = check.url.toString()
    }
  } else if (mode === 'shell') {
    if (typeof body.command !== 'string' || !body.command.trim()) {
      return jsonResponse({ ok: false, error: 'command_required', message: 'Shell 命令不能为空' }, 400)
    }
  } else if (mode === 'python') {
    if (typeof body.code !== 'string' || !body.code.trim()) {
      return jsonResponse({ ok: false, error: 'code_required', message: 'Python 代码不能为空' }, 400)
    }
  }

  if (!context?.sandbox?.commands || !context?.sandbox?.files) {
    return jsonResponse({ ok: false, error: 'sandbox_unavailable', message: 'Sandbox runtime is unavailable' }, 502)
  }

  const startedAt = Date.now()
  let responsePayload: Record<string, unknown> = { ok: false, mode }
  let responseStatus = 500
  const cleanupHelperFiles: string[] = []

  try {
    await context.sandbox.files.makeDir(workDir)

    if (mode === 'shell' || mode === 'python') {
      let command = String(body.command || '')
      if (mode === 'python') {
        await context.sandbox.files.write(`${workDir}/_toolbox_run.py`, String(body.code))
        cleanupHelperFiles.push('_toolbox_run.py')
        command = 'python3 _toolbox_run.py'
      }
      const res = await runSandboxCommandSafe(context.sandbox, command, { cwd: workDir, timeout })
      if (mode === 'python') {
        await runSandboxCommandSafe(context.sandbox, 'rm -f _toolbox_run.py', { cwd: workDir, timeout: 10 }).catch(() => {})
      }
      let artifact: PublishArtifactResult | undefined
      let publishError: string | undefined
      const rawPublishPaths = Array.isArray(body.publishPaths)
        ? body.publishPaths.map(item => String(item).trim()).filter(Boolean)
        : []
      if (rawPublishPaths.length > 0) {
        try {
          artifact = await publishFilesFromSandboxDir(
            context,
            workDir,
            {
              paths: rawPublishPaths,
              title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : `Sandbox ${mode} output`,
            },
            options,
          )
        } catch (err) {
          publishError = err instanceof Error ? err.message : String(err)
        }
      }
      responseStatus = 200
      responsePayload = {
        ok: Number(res.exitCode) === 0,
        mode,
        conversationId,
        exitCode: Number(res.exitCode),
        stdout: String(res.stdout || '').slice(-30_000),
        stderr: String(res.stderr || '').slice(-30_000),
        durationMs: Date.now() - startedAt,
        keepAlive,
        sandboxKilled: !keepAlive,
        ...(artifact ? { artifact } : {}),
        ...(publishError ? { publishError } : {}),
      }
    } else if (mode === 'screenshot') {
      const fullPage = body.fullPage !== false
      const viewportWidth = clampInt(body.viewportWidth, 1280, 320, 2560)
      const viewportHeight = clampInt(body.viewportHeight, 800, 240, 2000)
      const waitMs = clampInt(body.waitMs, 1200, 0, 10000)
      const script = buildPlaywrightScreenshotScript({
        url: validatedUrl,
        fullPage,
        viewportWidth,
        viewportHeight,
        waitMs,
      })
      await context.sandbox.files.write(`${workDir}/_shot.py`, script)
      cleanupHelperFiles.push('_shot.py')
      const res = await runSandboxCommandSafe(context.sandbox, 'python3 _shot.py', { cwd: workDir, timeout })
      if (Number(res.exitCode) !== 0) {
        responseStatus = 500
        responsePayload = {
          ok: false,
          mode,
          error: 'screenshot_failed',
          message: String(res.stderr || res.stdout || 'Playwright screenshot failed').slice(0, 800),
          durationMs: Date.now() - startedAt,
          keepAlive,
          sandboxKilled: !keepAlive,
        }
      } else {
        const meta = extractResultJson(String(res.stdout || ''))
        const artifact = await publishFilesFromSandboxDir(
          context,
          workDir,
          {
            path: 'screenshot.png',
            title: typeof body.title === 'string' && body.title.trim()
              ? body.title.trim()
              : `截图: ${String(meta.title || validatedUrl).slice(0, 80)}`,
          },
          options,
        )
        responseStatus = 200
        responsePayload = {
          ok: true,
          mode,
          conversationId,
          url: validatedUrl,
          finalUrl: typeof meta.finalUrl === 'string' ? meta.finalUrl : validatedUrl,
          title: typeof meta.title === 'string' ? meta.title : '',
          bytes: artifact.totalBytes,
          durationMs: Date.now() - startedAt,
          artifact,
          keepAlive,
          sandboxKilled: !keepAlive,
        }
      }
    } else {
      const rawHtml = typeof body.html === 'string' ? body.html : ''
      let targetUrl = validatedUrl
      if (rawHtml.trim()) {
        await context.sandbox.files.write(`${workDir}/input.html`, wrapHtmlIfFragment(rawHtml))
        cleanupHelperFiles.push('input.html')
        const pwdRes = await runSandboxCommandSafe(context.sandbox, 'pwd', { cwd: workDir, timeout: 10 })
        const absWorkDir = String(pwdRes.stdout || '').trim() || `/tmp/${workDir}`
        targetUrl = `file://${absWorkDir}/input.html`
      }
      const waitMs = clampInt(body.waitMs, 800, 0, 10000)
      const landscape = body.landscape === true
      const pdfScript = buildPlaywrightPdfScript({ url: targetUrl, waitMs, landscape })
      await context.sandbox.files.write(`${workDir}/_pdf.py`, pdfScript)
      cleanupHelperFiles.push('_pdf.py')
      const res = await runSandboxCommandSafe(context.sandbox, `python3 ${shellQuote('_pdf.py')}`, { cwd: workDir, timeout })
      if (Number(res.exitCode) !== 0) {
        responseStatus = 500
        responsePayload = {
          ok: false,
          mode,
          error: 'html_to_pdf_failed',
          message: String(res.stderr || res.stdout || 'Chromium PDF rendering failed').slice(0, 800),
          durationMs: Date.now() - startedAt,
          keepAlive,
          sandboxKilled: !keepAlive,
        }
      } else {
        const meta = extractResultJson(String(res.stdout || ''))
        const artifact = await publishFilesFromSandboxDir(
          context,
          workDir,
          {
            path: 'output.pdf',
            title: typeof body.title === 'string' && body.title.trim()
              ? body.title.trim()
              : `PDF: ${String(meta.title || 'HTML 导出').slice(0, 80)}`,
          },
          options,
        )
        responseStatus = 200
        responsePayload = {
          ok: true,
          mode,
          conversationId,
          title: typeof meta.title === 'string' ? meta.title : '',
          bytes: artifact.totalBytes,
          durationMs: Date.now() - startedAt,
          artifact,
          keepAlive,
          sandboxKilled: !keepAlive,
        }
      }
    }
  } catch (error) {
    responseStatus = 500
    responsePayload = {
      ok: false,
      mode,
      error: 'sandbox_toolbox_error',
      message: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt,
      keepAlive,
      sandboxKilled: !keepAlive,
    }
  } finally {
    if (keepAlive && cleanupHelperFiles.length > 0) {
      const rmCmd = `rm -f ${cleanupHelperFiles.map(shellQuote).join(' ')}`
      await runSandboxCommandSafe(context.sandbox, rmCmd, { cwd: workDir, timeout: 10 }).catch(() => {})
    }
    if (!keepAlive) {
      const killResult = await killSandboxSafely(context)
      responsePayload.sandboxKilled = killResult.killed
      if (killResult.error) responsePayload.killError = killResult.error
    } else {
      responsePayload.sandboxKilled = false
    }
  }

  return jsonResponse(responsePayload, responseStatus)
}

export async function onRequest(context: any): Promise<Response> {
  return handleSandboxRequest(context)
}
