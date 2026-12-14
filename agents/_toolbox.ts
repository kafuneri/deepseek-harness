import { randomBytes } from 'node:crypto'
import { readHeader } from './_auth.ts'
import {
  resolveBlobStore,
  SINGLE_ARTIFACT_FILE_MAX_BYTES,
  type BlobStoreLike,
} from './_blob-store.ts'
import { resolveDefaultModel } from './_gateway-config.ts'
import { normalizeGatewayRequest } from './_gateway-proxy.ts'

const B64_CHUNK_CHARS = 900_000
const MAX_SUMMARY_INPUT_CHARS = 18_000
const MAX_MARKDOWN_CHARS = 45_000
const MAX_EXTRACTED_LINKS = 40

export function envValue(context: any, key: string): string {
  const val = context?.env?.[key]
  return typeof val === 'string' ? val.trim() : ''
}

export function parseJsonBody(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // Ignore invalid JSON body strings.
    }
  }
  return {}
}

export function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'toolbox'
}

export function toolboxConversationId(context: any): string {
  const fromHeader = readHeader(context?.request?.headers, 'makers-conversation-id')?.trim()
  if (fromHeader) return fromHeader
  const fromCtxSnake = typeof context?.conversation_id === 'string' ? context.conversation_id.trim() : ''
  if (fromCtxSnake) return fromCtxSnake
  const fromCtxCamel = typeof context?.conversationId === 'string' ? context.conversationId.trim() : ''
  return fromCtxCamel || 'toolbox-oneshot'
}

export function toolboxWorkDir(context: any): string {
  return `projects/${safeSegment(toolboxConversationId(context))}/toolbox`
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function sanitizeFilename(raw: string, fallback = 'file.bin'): string {
  const base = String(raw || '').split(/[/\\]/).pop() || ''
  const cleaned = base
    .replace(/[\0\r\n\t<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120)
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback
  return cleaned
}

function isBlockedIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const octets = m.slice(1).map(n => Number.parseInt(n, 10))
  if (octets.some(n => !Number.isFinite(n) || n < 0 || n > 255)) return true
  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

export function validatePublicHttpUrl(raw: unknown): { ok: true; url: URL } | { ok: false; error: string } {
  const str = typeof raw === 'string' ? raw.trim() : ''
  if (!str) return { ok: false, error: 'URL 不能为空' }
  let url: URL
  try {
    url = new URL(str)
  } catch {
    return { ok: false, error: 'URL 格式无效' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: '仅支持 http:// 或 https:// 协议' }
  }
  if (url.username || url.password) {
    return { ok: false, error: 'URL 不允许包含用户名或密码' }
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (
    !host
    || host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host === '::1'
    || host === '::'
    || host.startsWith('fe80:')
    || host.startsWith('fc')
    || host.startsWith('fd')
    || host.startsWith('::ffff:')
    || /^\d+$/.test(host)
    || /^0x[0-9a-f]+$/i.test(host)
    || isBlockedIpv4(host)
  ) {
    return { ok: false, error: `禁止访问内网或受限主机: ${url.hostname}` }
  }
  return { ok: true, url }
}

/**
 * Write binary payload into sandbox without relying on binary support in sandbox.files.write().
 * Splits base64 ASCII chunks (divisible by 4) and decodes inside the sandbox using `base64 -d`.
 */
export async function writeBinaryToSandbox(
  sandbox: any,
  remotePath: string,
  data: Buffer | Uint8Array | string,
): Promise<number> {
  if (!sandbox?.files || !sandbox?.commands) {
    throw new Error('Sandbox files/commands API is unavailable.')
  }
  let base64 = typeof data === 'string'
    ? data.trim()
    : Buffer.from(data).toString('base64')
  const dataUriIdx = base64.indexOf(';base64,')
  if (typeof data === 'string' && base64.startsWith('data:') && dataUriIdx > 0) {
    base64 = base64.slice(dataUriIdx + ';base64,'.length)
  }
  base64 = base64.replace(/\s+/g, '')
  if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Error('Invalid base64 binary payload.')
  }

  const byteLen = Buffer.from(base64, 'base64').byteLength
  if (byteLen <= 0 || byteLen > SINGLE_ARTIFACT_FILE_MAX_BYTES) {
    throw new Error(`File size (${byteLen} bytes) must be between 1 B and 23 MB.`)
  }

  const slashIdx = remotePath.lastIndexOf('/')
  const workDir = slashIdx > 0 ? remotePath.slice(0, slashIdx) : undefined
  const targetName = slashIdx > 0 ? remotePath.slice(slashIdx + 1) : remotePath
  if (workDir) {
    await sandbox.files.makeDir(workDir)
  }

  const chunkPaths: string[] = []
  const chunkNames: string[] = []
  try {
    let partIdx = 0
    for (let offset = 0; offset < base64.length; offset += B64_CHUNK_CHARS) {
      const chunkName = `${targetName}.b64.${String(partIdx).padStart(3, '0')}`
      const chunkPath = workDir ? `${workDir}/${chunkName}` : chunkName
      await sandbox.files.write(chunkPath, base64.slice(offset, offset + B64_CHUNK_CHARS))
      chunkNames.push(chunkName)
      chunkPaths.push(chunkPath)
      partIdx += 1
    }
    const catArgs = chunkNames.map(shellQuote).join(' ')
    const cmd = `cat ${catArgs} | base64 -d > ${shellQuote(targetName)}`
    const res = await sandbox.commands.run(cmd, {
      ...(workDir ? { cwd: workDir } : {}),
      timeout: 60,
    })
    if (res.exitCode !== 0) {
      throw new Error(String(res.stderr || res.stdout || 'Failed to decode binary payload in sandbox.').trim())
    }
  } finally {
    if (chunkNames.length > 0) {
      const rmCmd = `rm -f ${chunkNames.map(shellQuote).join(' ')}`
      await sandbox.commands.run(rmCmd, {
        ...(workDir ? { cwd: workDir } : {}),
        timeout: 15,
      }).catch(() => {})
    }
    void chunkPaths
  }
  return byteLen
}

export async function runSandboxCommandSafe(
  sandbox: any,
  command: string,
  options?: { cwd?: string; timeout?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const res = await sandbox.commands.run(command, options)
    return {
      exitCode: Number(res?.exitCode ?? 0),
      stdout: String(res?.stdout || ''),
      stderr: String(res?.stderr || ''),
    }
  } catch (error: any) {
    const stdout = typeof error?.stdout === 'string' ? error.stdout : ''
    const stderr = typeof error?.stderr === 'string' ? error.stderr : ''
    const msg = error instanceof Error ? error.message : String(error)
    return {
      exitCode: typeof error?.exitCode === 'number' && error.exitCode !== 0 ? error.exitCode : 1,
      stdout,
      stderr: stderr || msg,
    }
  }
}

export async function killSandboxSafely(context: any): Promise<{ killed: boolean; error?: string }> {
  if (typeof context?.sandbox?.kill !== 'function') {
    return { killed: false }
  }
  try {
    await context.sandbox.kill()
    return { killed: true }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.warn('[toolbox] sandbox.kill failed:', error)
    return { killed: false, error: msg }
  }
}

export async function callGatewaySummary(
  context: any,
  text: string,
  customPrompt?: string,
): Promise<{ summary: string; model: string }> {
  const upstreamBaseUrl = envValue(context, 'AI_GATEWAY_BASE_URL').replace(/\/+$/, '')
  const apiKey = envValue(context, 'AI_GATEWAY_API_KEY')
  if (!upstreamBaseUrl || !apiKey) {
    throw new Error('AI_GATEWAY_BASE_URL or AI_GATEWAY_API_KEY is not configured')
  }
  const model = resolveDefaultModel(envValue(context, 'AI_GATEWAY_MODEL'))
  const snippet = String(text || '').trim().slice(0, MAX_SUMMARY_INPUT_CHARS)
  if (!snippet) {
    throw new Error('No text content available to summarize')
  }

  const instruction = typeof customPrompt === 'string' && customPrompt.trim()
    ? customPrompt.trim()
    : '请用简洁清晰的中文总结以下网页核心内容：给出 1 句总览、3-6 条关键要点，以及明确结论或数据（如有）。不要编造原文未提及的信息。'

  const body = normalizeGatewayRequest(
    {
      model,
      stream: false,
      enable_thinking: false,
      temperature: 0.3,
      max_tokens: 1500,
      messages: [
        { role: 'system', content: instruction },
        { role: 'user', content: snippet },
      ],
    },
    upstreamBaseUrl,
  )

  const response = await fetch(`${upstreamBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      'x-gateway-quota-bypass': 'true',
      'x-prompt-log': 'true',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  })
  if (!response.ok) {
    const errText = await response.text().catch(() => '')
    throw new Error(`AI summary failed: HTTP ${response.status} ${errText.slice(0, 200)}`.trim())
  }
  const data = await response.json() as {
    model?: string
    choices?: Array<{ message?: { content?: string } }>
  }
  const summary = String(data?.choices?.[0]?.message?.content || '').trim()
  if (!summary) {
    throw new Error('AI gateway returned empty summary')
  }
  return { summary, model: data?.model || model }
}

export async function createTempBlobUpload(
  context: any,
  filename: string,
  contentType: string,
  bytes: number,
  options?: { store?: BlobStoreLike },
): Promise<{ tempKey: string; uploadUrl: string; expiresAt: number }> {
  if (!Number.isFinite(bytes) || bytes < 1 || bytes > SINGLE_ARTIFACT_FILE_MAX_BYTES) {
    throw new Error(`文件大小 (${String(bytes)} bytes) 必须在 1 B 至 23 MB 之间`)
  }
  const store = await resolveBlobStore(context, options?.store)
  if (!store) {
    throw new Error('EdgeOne Blob 存储不可用')
  }
  if (typeof store.createUploadUrl !== 'function') {
    throw new Error('当前 Blob 存储不支持预签名直传')
  }
  const safeName = sanitizeFilename(filename, 'upload.bin')
  const tempKey = `tmp-uploads/${Date.now()}-${randomBytes(4).toString('hex')}/${safeName}`
  const ct = typeof contentType === 'string' && contentType.trim()
    ? contentType.trim()
    : 'application/octet-stream'
  const signed = await store.createUploadUrl(tempKey, {
    expireSeconds: 600,
    contentType: ct,
  })
  return {
    tempKey: signed.key || tempKey,
    uploadUrl: signed.url,
    expiresAt: signed.expiresAt,
  }
}

export async function readAndDeleteTempBlob(
  context: any,
  tempKey: string,
  options?: { store?: BlobStoreLike },
): Promise<{ bytes: Buffer; cleanup: () => Promise<void> }> {
  if (
    typeof tempKey !== 'string'
    || !tempKey.startsWith('tmp-uploads/')
    || tempKey.includes('..')
    || tempKey.includes('\\')
    || tempKey.includes('\0')
  ) {
    throw new Error('无效的临时文件 Key')
  }
  const store = await resolveBlobStore(context, options?.store)
  if (!store) {
    throw new Error('EdgeOne Blob 存储不可用')
  }
  const raw = await store.get(tempKey, { type: 'arrayBuffer', consistency: 'strong' })
  if (!raw) {
    throw new Error('临时上传文件不存在或已过期')
  }
  const bytes = Buffer.from(raw)
  if (bytes.byteLength > SINGLE_ARTIFACT_FILE_MAX_BYTES) {
    await store.delete(tempKey).catch(() => {})
    throw new Error('临时上传文件超过 23 MB 限制')
  }
  return {
    bytes,
    cleanup: async () => {
      await store.delete(tempKey).catch(() => {})
    },
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : ''
    })
}

function stripTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

export interface ExtractedWebPage {
  title: string
  description: string
  markdown: string
  links: Array<{ text: string; url: string }>
  textLength: number
  looksLikeSpaShell: boolean
}

export function extractReadableMarkdownFromHtml(html: string, baseUrl?: string): ExtractedWebPage {
  const source = String(html || '')
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(source)
  const title = titleMatch ? stripTags(titleMatch[1]) : ''

  const descMatch = /<meta\s+[^>]*?(?:name=["']description["']|property=["']og:description["'])[^>]*?content=["']([^"']*)["'][^>]*>/i.exec(source)
    || /<meta\s+[^>]*?content=["']([^"']*)["'][^>]*?(?:name=["']description["']|property=["']og:description["'])[^>]*>/i.exec(source)
  const description = descMatch ? decodeHtmlEntities(descMatch[1]).trim() : ''

  const strippedFull = source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')

  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(strippedFull)
  const bodyHtml = bodyMatch ? bodyMatch[1] : strippedFull
  const mainMatch = /<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(bodyHtml)
  const candidate = mainMatch && stripTags(mainMatch[2]).length >= 200 ? mainMatch[2] : bodyHtml

  const links: Array<{ text: string; url: string }> = []
  const seenUrls = new Set<string>()
  const withLinks = candidate.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
    const label = stripTags(inner)
    const rawHref = decodeHtmlEntities(String(href || '')).trim()
    if (!rawHref || rawHref.startsWith('#') || /^(?:javascript|mailto|tel):/i.test(rawHref)) {
      return label
    }
    let resolved = rawHref
    if (baseUrl) {
      try {
        resolved = new URL(rawHref, baseUrl).toString()
      } catch {
        // Keep raw href if URL resolution fails.
      }
    }
    if ((resolved.startsWith('http://') || resolved.startsWith('https://')) && !seenUrls.has(resolved) && links.length < MAX_EXTRACTED_LINKS) {
      seenUrls.add(resolved)
      links.push({ text: label || resolved, url: resolved })
    }
    return label ? `[${label}](${resolved})` : resolved
  })

  let md = withLinks
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, code) => `\n\n\`\`\`\n${decodeHtmlEntities(code.replace(/<[^>]+>/g, '')).trim()}\n\`\`\`\n\n`)
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => {
      const hashes = '#'.repeat(Number(level))
      const text = stripTags(inner)
      return text ? `\n\n${hashes} ${text}\n\n` : ''
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => {
      const text = stripTags(inner)
      return text ? `\n- ${text}` : ''
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|tr|blockquote|header|footer|aside|table|ul|ol)>/gi, '\n\n')
    .replace(/<(?:th|td)\b[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '')

  md = decodeHtmlEntities(md)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  if (md.length > MAX_MARKDOWN_CHARS) {
    md = `${md.slice(0, MAX_MARKDOWN_CHARS)}\n\n... (truncated)`
  }

  const plainBodyLen = stripTags(bodyHtml).length
  const hasSpaMount = /id=["'](?:root|app|__next|__nuxt)["']/i.test(source)
  const hasNoscriptHint = /enable javascript|requires? javascript|请开启\s*javascript/i.test(source)
  const looksLikeSpaShell = plainBodyLen < 120 || (hasSpaMount && plainBodyLen < 260) || hasNoscriptHint

  return {
    title,
    description,
    markdown: md,
    links,
    textLength: md.length,
    looksLikeSpaShell,
  }
}
