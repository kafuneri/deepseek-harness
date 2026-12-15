import { randomBytes } from 'node:crypto'
import { readHeader } from './_auth.ts'
import {
  ARTIFACT_TTL_MS,
  enforceQuota,
  loadManifest,
  resolveBlobStore,
  saveManifest,
  SINGLE_ARTIFACT_FILE_MAX_BYTES,
  toArrayBuffer,
  withManifestLock,
  type ArtifactFileEntry,
  type ArtifactManifestEntry,
  type BlobStoreLike,
  type QuotaStats,
} from './_blob-store.ts'
import { ensureWorkspace, normalizeWorkspacePath } from './_workspace.ts'

export const MAX_ARTIFACT_FILES = 40

const IGNORED_PATH_SEGMENTS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '__pycache__',
  '.cache',
  'preview',
  '.DS_Store',
])

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

export interface PublishArtifactInput {
  path?: string
  paths?: string[]
  entry?: string
  title?: string
}

export interface PublishedArtifactFile {
  path: string
  bytes: number
  contentType: string
  url: string
}

export interface PublishArtifactResult {
  ok: true
  id: string
  url: string
  indexUrl: string
  path: string
  expiresAt: string
  ttlDays: number
  totalBytes: number
  files: PublishedArtifactFile[]
  skippedEmptyFiles?: string[]
  quota: QuotaStats
}

interface DiscoveredFile {
  relPath: string
  bytes: number
}

export function guessContentType(filePath: string): string {
  const base = filePath.split('/').pop() || ''
  const dot = base.lastIndexOf('.')
  if (dot < 0) return 'application/octet-stream'
  const ext = base.slice(dot).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return (
    lower === 'local'
    || lower === 'localhost'
    || lower === '127.0.0.1'
    || lower === '0.0.0.0'
    || lower === '::1'
    || lower === '[::1]'
  )
}

function isInternalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return (
    isLoopbackHost(lower)
    || lower.endsWith('.qcloudteo.com')
  )
}

function parsePublicOrigin(candidate: string | null | undefined): string | undefined {
  if (!candidate || typeof candidate !== 'string') return undefined
  try {
    const parsed = new URL(candidate.trim())
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
    if (isInternalHost(parsed.hostname)) return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

export function requestOrigin(context: any): string | undefined {
  const headers = context?.request?.headers
  const publicOriginHeader = parsePublicOrigin(readHeader(headers, 'x-public-origin'))
  if (publicOriginHeader) return publicOriginHeader

  const forwardedHost = readHeader(headers, 'x-forwarded-host')?.split(',')[0]?.trim()
  if (forwardedHost) {
    const forwardedProto = readHeader(headers, 'x-forwarded-proto')?.split(',')[0]?.trim() || 'https'
    const proto = forwardedProto === 'http' ? 'http' : 'https'
    const origin = parsePublicOrigin(`${proto}://${forwardedHost}`)
    if (origin) return origin
  }

  const originHeader = parsePublicOrigin(readHeader(headers, 'origin'))
  if (originHeader) return originHeader

  const hostHeader = readHeader(headers, 'host')?.split(',')[0]?.trim()
  if (hostHeader) {
    const origin = parsePublicOrigin(`https://${hostHeader}`)
    if (origin) return origin
  }

  const refererOrigin = parsePublicOrigin(readHeader(headers, 'referer'))
  if (refererOrigin) return refererOrigin

  if (typeof context?.request?.url === 'string') {
    const reqOrigin = parsePublicOrigin(context.request.url)
    if (reqOrigin) return reqOrigin
  }

  return undefined
}

export function generateArtifactId(now = Date.now()): string {
  const d = new Date(now)
  const y = String(d.getUTCFullYear())
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0')
  const da = String(d.getUTCDate()).padStart(2, '0')
  const h = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  const s = String(d.getUTCSeconds()).padStart(2, '0')
  const rand = randomBytes(3).toString('hex')
  return `${y}${mo}${da}-${h}${mi}${s}-${rand}`
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function encodePathSegments(relPath: string): string {
  return relPath.split('/').map(seg => encodeURIComponent(seg)).join('/')
}

function normalizeArtifactTarget(raw: string): string | null {
  const trimmed = raw.trim().replaceAll('\\', '/').replace(/\/+$/, '')
  if (!trimmed || trimmed === '.' || trimmed === './') return '.'
  if (trimmed.startsWith('-')) return null
  const normalized = normalizeWorkspacePath(trimmed)
  if (!normalized) return null
  if (normalized.split('/').some(seg => /^[!()]+$/.test(seg))) return null
  return normalized
}

function shouldIgnoreRelPath(relPath: string): boolean {
  const parts = relPath.split('/')
  if (parts.some(part => IGNORED_PATH_SEGMENTS.has(part))) return true
  const base = parts[parts.length - 1] || ''
  return base.startsWith('.') || base.endsWith('.tmp')
}

function sanitizeUploadError(raw: string, signedUrl: string): string {
  let msg = raw.replaceAll(signedUrl, '<signed-url>')
  msg = msg.replace(/https?:\/\/\S+/gi, '<url>')
  msg = msg.trim()
  return msg.slice(0, 400) || 'curl upload failed'
}

async function discoverSandboxFiles(
  context: any,
  root: string,
  targets: string[],
): Promise<DiscoveredFile[]> {
  const safeTargets = targets.map(t => (t === '.' ? '.' : `./${t}`))
  const quotedTargets = safeTargets.map(t => shellQuote(t)).join(' ')
  const pruneExpr = [...IGNORED_PATH_SEGMENTS]
    .map(name => `-name ${shellQuote(name)}`)
    .join(' -o ')
  const cmd = `find ${quotedTargets} \\( ${pruneExpr} \\) -prune -o -type f -printf '%s\\t%p\\n'`
  let result: { exitCode: number; stdout?: string; stderr?: string }
  try {
    result = await context.sandbox.commands.run(cmd, { cwd: root, timeout: 30 })
  } catch (error: any) {
    const detail = (typeof error?.stderr === 'string' && error.stderr.trim())
      || (error instanceof Error ? error.message : String(error))
    throw new Error(`Failed to inspect workspace path(s) (${targets.join(', ')}): ${detail}`)
  }
  if (result.exitCode !== 0) {
    throw new Error(String(result.stderr || result.stdout || 'Failed to inspect files in sandbox.').trim())
  }

  const seen = new Map<string, DiscoveredFile>()
  for (const line of String(result.stdout || '').split('\n')) {
    const trimmed = line.trimEnd()
    if (!trimmed) continue
    const tab = trimmed.indexOf('\t')
    if (tab <= 0) continue
    const size = Number.parseInt(trimmed.slice(0, tab), 10)
    const normalized = normalizeWorkspacePath(trimmed.slice(tab + 1))
    if (!normalized || shouldIgnoreRelPath(normalized) || !Number.isFinite(size)) continue
    seen.set(normalized, { relPath: normalized, bytes: size })
  }

  return [...seen.values()].sort((left, right) => left.relPath.localeCompare(right.relPath))
}

async function uploadFileViaPresignedUrl(
  context: any,
  root: string,
  relPath: string,
  contentType: string,
  signedUrl: string,
): Promise<void> {
  const cmd = [
    `curl -sS -w '\\nHTTP_STATUS:%{http_code}\\n' --max-time 120 -X PUT`,
    `-H 'Expect:'`,
    `-H ${shellQuote(`Content-Type: ${contentType}`)}`,
    `-T ${shellQuote(relPath)}`,
    `${shellQuote(signedUrl)} 2>&1; printf 'CURL_EXIT:%s\\n' "$?"`,
  ].join(' ')
  let res: { exitCode: number; stdout?: string; stderr?: string }
  try {
    res = await context.sandbox.commands.run(cmd, { cwd: root, timeout: 120 })
  } catch (error) {
    const detail = sanitizeUploadError(error instanceof Error ? error.message : String(error), signedUrl)
    throw new Error(`Failed to upload ${relPath} to Blob: ${detail}`)
  }
  const combined = `${String(res.stdout || '')}\n${String(res.stderr || '')}`
  const exitMatch = combined.match(/CURL_EXIT:(\d+)/)
  const curlExit = exitMatch ? Number.parseInt(exitMatch[1], 10) : res.exitCode
  const statusMatch = combined.match(/HTTP_STATUS:(\d{3})/)
  const httpStatus = statusMatch ? Number.parseInt(statusMatch[1], 10) : undefined

  if (curlExit !== 0 || (httpStatus !== undefined && (httpStatus < 200 || httpStatus >= 300))) {
    const cleanOutput = combined
      .replace(/CURL_EXIT:\d+\r?\n?/g, '')
      .replace(/HTTP_STATUS:\d+\r?\n?/g, '')
    const detail = sanitizeUploadError(
      cleanOutput || (httpStatus !== undefined ? `HTTP ${httpStatus}` : `curl exit ${String(curlExit)}`),
      signedUrl,
    )
    throw new Error(`Failed to upload ${relPath} to Blob: ${detail}`)
  }
}

async function uploadFileViaFallbackSet(
  context: any,
  root: string,
  store: BlobStoreLike,
  blobKey: string,
  relPath: string,
): Promise<void> {
  let res: { exitCode?: number; stdout?: string } = { exitCode: 1 }
  try {
    res = await context.sandbox.commands.run(`base64 ${shellQuote(relPath)}`, { cwd: root, timeout: 60 })
  } catch {
    res = { exitCode: 1 }
  }
  let bytes: Buffer
  if (res.exitCode === 0 && typeof res.stdout === 'string' && res.stdout.trim()) {
    bytes = Buffer.from(res.stdout.replace(/\s+/g, ''), 'base64')
  } else {
    const raw = await context.sandbox.files.read(`${root}/${relPath}`)
    const text = typeof raw === 'string'
      ? raw
      : raw instanceof Uint8Array
        ? Buffer.from(raw).toString('utf8')
        : raw instanceof ArrayBuffer
          ? Buffer.from(raw).toString('utf8')
          : typeof raw?.content === 'string'
            ? raw.content
            : ''
    bytes = Buffer.from(text, 'utf8')
  }
  await store.set(blobKey, toArrayBuffer(bytes), { cacheControl: 'private, max-age=300' })
}

function normalizeArtifactTargets(input: PublishArtifactInput = {}): string[] {
  const rawTargets: string[] = Array.isArray(input.paths) && input.paths.length > 0
    ? input.paths.map(item => String(item))
    : typeof input.path === 'string' && input.path.trim()
      ? [input.path]
      : ['.']

  const normalizedTargets: string[] = []
  for (const target of rawTargets) {
    const norm = normalizeArtifactTarget(target)
    if (!norm) throw new Error(`Invalid artifact path: ${target}`)
    if (!normalizedTargets.includes(norm)) normalizedTargets.push(norm)
  }
  return normalizedTargets.includes('.') ? ['.'] : normalizedTargets
}

export async function publishFilesFromSandboxDir(
  context: any,
  root: string,
  input: PublishArtifactInput = {},
  options?: { store?: BlobStoreLike; now?: number },
): Promise<PublishArtifactResult> {
  const effectiveTargets = normalizeArtifactTargets(input)
  const files = await discoverSandboxFiles(context, root, effectiveTargets)
  if (files.length === 0) {
    throw new Error('No publishable files found at the specified workspace path(s).')
  }

  const isExplicitSingleFile = effectiveTargets.length === 1
    && effectiveTargets[0] !== '.'
    && files.length === 1
    && files[0].relPath === effectiveTargets[0]
  if (isExplicitSingleFile && files[0].bytes <= 0) {
    throw new Error(`Cannot publish empty file: ${files[0].relPath}`)
  }

  const nonEmptyFiles = files.filter(file => file.bytes > 0)
  const skippedEmptyFiles = files.filter(file => file.bytes <= 0).map(file => file.relPath)
  if (nonEmptyFiles.length === 0) {
    throw new Error('No non-empty publishable files found at the specified workspace path(s).')
  }
  if (nonEmptyFiles.length > MAX_ARTIFACT_FILES) {
    throw new Error(`Too many files (${nonEmptyFiles.length}) to publish at once (max ${MAX_ARTIFACT_FILES}). Specify narrower path/paths.`)
  }

  let totalBytes = 0
  for (const file of nonEmptyFiles) {
    if (file.bytes > SINGLE_ARTIFACT_FILE_MAX_BYTES) {
      const mb = (file.bytes / (1024 * 1024)).toFixed(2)
      throw new Error(`File ${file.relPath} is ${mb} MB, exceeding the 23 MB single-file limit.`)
    }
    totalBytes += file.bytes
  }

  let entry: string | undefined
  if (typeof input.entry === 'string' && input.entry.trim()) {
    const normalizedEntry = normalizeWorkspacePath(input.entry)
    if (!normalizedEntry || !nonEmptyFiles.some(file => file.relPath === normalizedEntry)) {
      throw new Error(`Entry file "${input.entry}" was not found among published files.`)
    }
    entry = normalizedEntry
  } else if (nonEmptyFiles.length === 1) {
    entry = nonEmptyFiles[0].relPath
  } else if (nonEmptyFiles.some(file => file.relPath === 'index.html')) {
    entry = 'index.html'
  }

  const store = await resolveBlobStore(context, options?.store)
  if (!store) {
    throw new Error('EdgeOne Blob storage is unavailable; cannot publish durable artifact.')
  }

  const now = options?.now ?? Date.now()
  await withManifestLock(async () => {
    const manifest = await loadManifest(store, now)
    const preEnforcement = await enforceQuota(store, manifest, now, totalBytes)
    const availableBytes = Math.max(0, preEnforcement.stats.artifactCapBytes - preEnforcement.stats.artifactsBytes)
    if (totalBytes > availableBytes) {
      if (preEnforcement.expiredArtifacts > 0 || preEnforcement.evictedSessions > 0 || preEnforcement.evictedArtifacts > 0) {
        await saveManifest(store, manifest)
      }
      const needMb = (totalBytes / (1024 * 1024)).toFixed(2)
      const availMb = (availableBytes / (1024 * 1024)).toFixed(2)
      throw new Error(
        `Artifact bundle (${needMb} MB) exceeds remaining artifact quota (${availMb} MB under the shared 300 MB limit).`,
      )
    }
  })

  const artifactId = generateArtifactId(now)
  const uploadedFiles: ArtifactFileEntry[] = []
  try {
    for (const file of nonEmptyFiles) {
      const contentType = guessContentType(file.relPath)
      const blobKey = `artifacts/${artifactId}/${file.relPath}`
      if (typeof store.createUploadUrl === 'function') {
        const { url: uploadUrl } = await store.createUploadUrl(blobKey, {
          expireSeconds: 600,
          contentType,
        })
        await uploadFileViaPresignedUrl(context, root, file.relPath, contentType, uploadUrl)
      } else {
        await uploadFileViaFallbackSet(context, root, store, blobKey, file.relPath)
      }
      uploadedFiles.push({
        relPath: file.relPath,
        blobKey,
        bytes: file.bytes,
        contentType,
      })
    }
  } catch (error) {
    await Promise.allSettled(uploadedFiles.map(file => store.delete(file.blobKey)))
    throw error
  }

  const expiresAt = now + ARTIFACT_TTL_MS
  const title = typeof input.title === 'string' && input.title.trim()
    ? input.title.trim().slice(0, 120)
    : undefined

  const entryRecord: ArtifactManifestEntry = {
    id: artifactId,
    createdAt: now,
    expiresAt,
    totalBytes,
    ...(entry ? { entry } : {}),
    ...(title ? { title } : {}),
    files: uploadedFiles,
  }

  const finalEnforcement = await withManifestLock(async () => {
    const freshManifest = await loadManifest(store, now)
    freshManifest.artifacts[artifactId] = entryRecord
    const enforcement = await enforceQuota(store, freshManifest, now)
    await saveManifest(store, freshManifest)
    return enforcement
  })

  const origin = requestOrigin(context)
  const indexPath = `/artifacts/${artifactId}/`
  const primaryPath = entry
    ? `/artifacts/${artifactId}/${encodePathSegments(entry)}`
    : indexPath
  const makeUrl = (path: string): string => (origin ? `${origin}${path}` : path)

  return {
    ok: true,
    id: artifactId,
    url: makeUrl(primaryPath),
    indexUrl: makeUrl(indexPath),
    path: primaryPath,
    expiresAt: new Date(expiresAt).toISOString(),
    ttlDays: 7,
    totalBytes,
    files: uploadedFiles.map(file => ({
      path: file.relPath,
      bytes: file.bytes,
      contentType: file.contentType,
      url: makeUrl(`/artifacts/${artifactId}/${encodePathSegments(file.relPath)}`),
    })),
    ...(skippedEmptyFiles.length > 0 ? { skippedEmptyFiles } : {}),
    quota: finalEnforcement.stats,
  }
}

export async function publishBufferArtifact(
  context: any,
  filename: string,
  data: Uint8Array | Buffer | string,
  options?: { title?: string; contentType?: string; store?: BlobStoreLike; now?: number },
): Promise<PublishArtifactResult> {
  const relPath = normalizeWorkspacePath(filename)
  if (!relPath) {
    throw new Error(`Invalid artifact filename: ${filename}`)
  }
  const bytes = typeof data === 'string'
    ? Buffer.from(data, 'utf8')
    : Buffer.from(data)
  if (bytes.byteLength <= 0) {
    throw new Error(`Cannot publish empty file: ${relPath}`)
  }
  if (bytes.byteLength > SINGLE_ARTIFACT_FILE_MAX_BYTES) {
    const mb = (bytes.byteLength / (1024 * 1024)).toFixed(2)
    throw new Error(`File ${relPath} is ${mb} MB, exceeding the 23 MB single-file limit.`)
  }
  const store = await resolveBlobStore(context, options?.store)
  if (!store) {
    throw new Error('EdgeOne Blob storage is unavailable; cannot publish durable artifact.')
  }
  const now = options?.now ?? Date.now()
  const totalBytes = bytes.byteLength

  await withManifestLock(async () => {
    const manifest = await loadManifest(store, now)
    const preEnforcement = await enforceQuota(store, manifest, now, totalBytes)
    const availableBytes = Math.max(0, preEnforcement.stats.artifactCapBytes - preEnforcement.stats.artifactsBytes)
    if (totalBytes > availableBytes) {
      if (preEnforcement.expiredArtifacts > 0 || preEnforcement.evictedSessions > 0 || preEnforcement.evictedArtifacts > 0) {
        await saveManifest(store, manifest)
      }
      const needMb = (totalBytes / (1024 * 1024)).toFixed(2)
      const availMb = (availableBytes / (1024 * 1024)).toFixed(2)
      throw new Error(
        `Artifact bundle (${needMb} MB) exceeds remaining artifact quota (${availMb} MB under the shared 300 MB limit).`,
      )
    }
  })

  const artifactId = generateArtifactId(now)
  const contentType = options?.contentType || guessContentType(relPath)
  const blobKey = `artifacts/${artifactId}/${relPath}`
  await store.set(blobKey, toArrayBuffer(bytes), { cacheControl: 'private, max-age=300' })

  const expiresAt = now + ARTIFACT_TTL_MS
  const title = typeof options?.title === 'string' && options.title.trim()
    ? options.title.trim().slice(0, 120)
    : undefined
  const uploadedFiles: ArtifactFileEntry[] = [{
    relPath,
    blobKey,
    bytes: totalBytes,
    contentType,
  }]
  const entryRecord: ArtifactManifestEntry = {
    id: artifactId,
    createdAt: now,
    expiresAt,
    totalBytes,
    entry: relPath,
    ...(title ? { title } : {}),
    files: uploadedFiles,
  }

  const finalEnforcement = await withManifestLock(async () => {
    const freshManifest = await loadManifest(store, now)
    freshManifest.artifacts[artifactId] = entryRecord
    const enforcement = await enforceQuota(store, freshManifest, now)
    await saveManifest(store, freshManifest)
    return enforcement
  })

  const origin = requestOrigin(context)
  const indexPath = `/artifacts/${artifactId}/`
  const primaryPath = `/artifacts/${artifactId}/${encodePathSegments(relPath)}`
  const makeUrl = (p: string): string => (origin ? `${origin}${p}` : p)

  return {
    ok: true,
    id: artifactId,
    url: makeUrl(primaryPath),
    indexUrl: makeUrl(indexPath),
    path: primaryPath,
    expiresAt: new Date(expiresAt).toISOString(),
    ttlDays: 7,
    totalBytes,
    files: [{
      path: relPath,
      bytes: totalBytes,
      contentType,
      url: makeUrl(primaryPath),
    }],
    quota: finalEnforcement.stats,
  }
}

export async function publishWorkspaceArtifacts(
  context: any,
  conversationId: string,
  input: PublishArtifactInput = {},
  options?: { store?: BlobStoreLike; now?: number },
): Promise<PublishArtifactResult> {
  normalizeArtifactTargets(input)
  const root = await ensureWorkspace(context, conversationId)
  return publishFilesFromSandboxDir(context, root, input, options)
}
