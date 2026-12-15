import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'

export const DSH_BLOB_STORE_NAME = 'dsh-storage'
export const MANIFEST_KEY = 'manifest.json'

export const TOTAL_SOFT_QUOTA_BYTES = 300 * 1024 * 1024
export const SESSIONS_SOFT_QUOTA_BYTES = 200 * 1024 * 1024
export const SINGLE_SESSION_MAX_BYTES = 8 * 1024 * 1024
export const SINGLE_ARTIFACT_FILE_MAX_BYTES = 23 * 1024 * 1024
export const SINGLE_STATE_MAX_BYTES = 2 * 1024 * 1024
export const ARTIFACT_TTL_MS = 7 * 24 * 60 * 60 * 1000

export type BlobInput = string | ArrayBuffer | Blob | ReadableStream

export interface BlobStoreLike {
  get(
    key: string,
    options?: { type?: 'text' | 'json' | 'arrayBuffer' | 'blob' | 'stream'; consistency?: 'eventual' | 'strong' },
  ): Promise<any>
  getMetadata?(
    key: string,
    options?: { consistency?: 'eventual' | 'strong' },
  ): Promise<{ cacheControl?: string; contentType?: string; etag?: string; headers?: Record<string, string> } | null>
  set(key: string, value: BlobInput, options?: { cacheControl?: string | null }): Promise<void>
  setJSON(key: string, value: unknown, options?: { cacheControl?: string | null }): Promise<void>
  delete(key: string): Promise<void>
  createUploadUrl?(
    key: string,
    options?: { expireSeconds?: number; contentType?: string },
  ): Promise<{ url: string; key: string; expiresAt: number }>
}

export interface SessionManifestEntry {
  relPath: string
  blobKey: string
  bytes: number
  updatedAt: number
  encoding: 'raw' | 'gzip'
}

export interface StateManifestEntry {
  relPath: string
  blobKey: string
  bytes: number
  updatedAt: number
  encoding: 'gzip' | 'raw'
}

export interface ArtifactFileEntry {
  relPath: string
  blobKey: string
  bytes: number
  contentType: string
}

export interface ArtifactManifestEntry {
  id: string
  createdAt: number
  expiresAt: number
  totalBytes: number
  entry?: string
  title?: string
  files: ArtifactFileEntry[]
}

export interface StorageManifest {
  version: 1
  updatedAt: number
  sessions: Record<string, SessionManifestEntry>
  state: Record<string, StateManifestEntry>
  artifacts: Record<string, ArtifactManifestEntry>
}

export interface QuotaStats {
  sessionsBytes: number
  stateBytes: number
  sessionsTotalBytes: number
  artifactsBytes: number
  totalBytes: number
  artifactCapBytes: number
  totalQuotaBytes: number
  sessionsQuotaBytes: number
}

export interface QuotaEnforcementResult {
  evictedSessions: number
  evictedArtifacts: number
  expiredArtifacts: number
  stats: QuotaStats
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

export function createEmptyManifest(now = Date.now()): StorageManifest {
  return {
    version: 1,
    updatedAt: now,
    sessions: {},
    state: {},
    artifacts: {},
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonNegInt(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback
}

function nonEmptyStr(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function normalizeManifest(raw: unknown, now = Date.now()): StorageManifest {
  const root = asObject(raw)
  if (!root) return createEmptyManifest(now)

  const manifest: StorageManifest = {
    version: 1,
    updatedAt: nonNegInt(root.updatedAt, now),
    sessions: {},
    state: {},
    artifacts: {},
  }

  const rawSessions = asObject(root.sessions)
  if (rawSessions) {
    for (const [key, item] of Object.entries(rawSessions)) {
      const obj = asObject(item)
      if (!obj) continue
      const relPath = nonEmptyStr(obj.relPath) ?? key
      const blobKey = nonEmptyStr(obj.blobKey)
      if (!relPath || !blobKey) continue
      manifest.sessions[key] = {
        relPath,
        blobKey,
        bytes: nonNegInt(obj.bytes),
        updatedAt: nonNegInt(obj.updatedAt),
        encoding: obj.encoding === 'gzip' ? 'gzip' : 'raw',
      }
    }
  }

  const rawState = asObject(root.state)
  if (rawState) {
    for (const [key, item] of Object.entries(rawState)) {
      const obj = asObject(item)
      if (!obj) continue
      const relPath = nonEmptyStr(obj.relPath) ?? key
      const blobKey = nonEmptyStr(obj.blobKey)
      if (!relPath || !blobKey) continue
      manifest.state[key] = {
        relPath,
        blobKey,
        bytes: nonNegInt(obj.bytes),
        updatedAt: nonNegInt(obj.updatedAt),
        encoding: obj.encoding === 'raw' ? 'raw' : 'gzip',
      }
    }
  }

  const rawArtifacts = asObject(root.artifacts)
  if (rawArtifacts) {
    for (const [key, item] of Object.entries(rawArtifacts)) {
      const obj = asObject(item)
      if (!obj) continue
      const id = nonEmptyStr(obj.id) ?? key
      const filesRaw = Array.isArray(obj.files) ? obj.files : []
      const files: ArtifactFileEntry[] = []
      let computedBytes = 0
      for (const f of filesRaw) {
        const fObj = asObject(f)
        if (!fObj) continue
        const relPath = nonEmptyStr(fObj.relPath)
        const blobKey = nonEmptyStr(fObj.blobKey)
        if (!relPath || !blobKey) continue
        const bytes = nonNegInt(fObj.bytes)
        computedBytes += bytes
        files.push({
          relPath,
          blobKey,
          bytes,
          contentType: nonEmptyStr(fObj.contentType) ?? 'application/octet-stream',
        })
      }
      const createdAt = nonNegInt(obj.createdAt, now)
      const expiresAt = nonNegInt(obj.expiresAt, createdAt + ARTIFACT_TTL_MS)
      const entry = nonEmptyStr(obj.entry) ?? undefined
      const title = nonEmptyStr(obj.title) ?? undefined
      manifest.artifacts[id] = {
        id,
        createdAt,
        expiresAt,
        totalBytes: nonNegInt(obj.totalBytes, computedBytes) || computedBytes,
        ...(entry ? { entry } : {}),
        ...(title ? { title } : {}),
        files,
      }
    }
  }

  return manifest
}

async function serializeBlobInput(value: BlobInput): Promise<Buffer | string> {
  if (typeof value === 'string') return value
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  }
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return Buffer.from(await value.arrayBuffer())
  }
  if (value && typeof (value as ReadableStream).getReader === 'function') {
    const reader = (value as ReadableStream<Uint8Array>).getReader()
    const chunks: Uint8Array[] = []
    for (;;) {
      const { done, value: chunk } = await reader.read()
      if (done) break
      if (chunk) chunks.push(chunk)
    }
    return Buffer.concat(chunks.map(c => Buffer.from(c)))
  }
  return Buffer.from(String(value))
}

export function createLocalFileBlobStore(rootDir: string): BlobStoreLike {
  const base = resolve(rootDir)

  function resolveKeyPath(key: string): string {
    const cleaned = String(key).replace(/^\/+/, '')
    if (!cleaned || cleaned.includes('\0')) throw new Error(`Invalid local blob key: ${key}`)
    const full = resolve(base, cleaned)
    if (!full.startsWith(base + sep)) {
      throw new Error(`Invalid local blob key: ${key}`)
    }
    return full
  }

  return {
    async get(key, options = {}) {
      try {
        const buf = await readFile(resolveKeyPath(key))
        const type = options.type ?? 'text'
        if (type === 'json') return JSON.parse(buf.toString('utf8'))
        if (type === 'arrayBuffer') return toArrayBuffer(buf)
        if (type === 'blob') return new Blob([toArrayBuffer(buf)])
        if (type === 'stream') {
          return new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(buf))
              controller.close()
            },
          })
        }
        return buf.toString('utf8')
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
          return null
        }
        throw error
      }
    },
    async getMetadata(key) {
      try {
        await stat(resolveKeyPath(key))
        return {}
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
          return null
        }
        throw error
      }
    },
    async set(key, value) {
      const target = resolveKeyPath(key)
      await mkdir(dirname(target), { recursive: true })
      const data = await serializeBlobInput(value)
      await writeFile(target, data)
    },
    async setJSON(key, value) {
      await this.set(key, JSON.stringify(value))
    },
    async delete(key) {
      try {
        await unlink(resolveKeyPath(key))
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
        throw error
      }
    },
  }
}

let cachedStorePromise: Promise<BlobStoreLike | null> | null = null
let warnedStoreUnavailable = false
let manifestLockTail: Promise<void> = Promise.resolve()

/** Serialize in-process manifest.json read-modify-write operations so slow uploads cannot clobber concurrent writes. */
export async function withManifestLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = manifestLockTail.then(() => fn())
  manifestLockTail = run.then(
    () => undefined,
    () => undefined,
  )
  return await run
}

function warnOnce(error: unknown): void {
  if (warnedStoreUnavailable) return
  warnedStoreUnavailable = true
  const message = error instanceof Error ? error.message : String(error)
  console.warn(`[blob-store] EO Blob unavailable (running fail-soft): ${message}`)
}

export async function resolveBlobStore(context: any, override?: BlobStoreLike): Promise<BlobStoreLike | null> {
  if (override) return override
  const localDir = typeof context?.env?.LOCAL_BLOB_DIR === 'string'
    ? context.env.LOCAL_BLOB_DIR.trim()
    : ''
  if (localDir) return createLocalFileBlobStore(localDir)

  if (!cachedStorePromise) {
    cachedStorePromise = (async () => {
      try {
        const mod = await import('@edgeone/pages-blob')
        return mod.getStore({ name: DSH_BLOB_STORE_NAME, consistency: 'strong' } as any) as unknown as BlobStoreLike
      } catch (error) {
        warnOnce(error)
        return null
      }
    })()
  }
  return cachedStorePromise
}

export async function loadManifest(store: BlobStoreLike, now = Date.now()): Promise<StorageManifest> {
  const raw = await store.get(MANIFEST_KEY, { type: 'json', consistency: 'strong' })
  return normalizeManifest(raw, now)
}

export async function saveManifest(store: BlobStoreLike, manifest: StorageManifest): Promise<void> {
  await store.setJSON(MANIFEST_KEY, manifest, { cacheControl: 'no-store' })
}

export function computeQuotaStats(manifest: StorageManifest): QuotaStats {
  let sessionsBytes = 0
  for (const entry of Object.values(manifest.sessions)) {
    sessionsBytes += nonNegInt(entry.bytes)
  }
  let stateBytes = 0
  for (const entry of Object.values(manifest.state)) {
    stateBytes += nonNegInt(entry.bytes)
  }
  let artifactsBytes = 0
  for (const entry of Object.values(manifest.artifacts)) {
    artifactsBytes += nonNegInt(entry.totalBytes)
  }
  const sessionsTotalBytes = sessionsBytes + stateBytes
  const totalBytes = sessionsTotalBytes + artifactsBytes
  const artifactCapBytes = Math.max(0, TOTAL_SOFT_QUOTA_BYTES - sessionsTotalBytes)
  return {
    sessionsBytes,
    stateBytes,
    sessionsTotalBytes,
    artifactsBytes,
    totalBytes,
    artifactCapBytes,
    totalQuotaBytes: TOTAL_SOFT_QUOTA_BYTES,
    sessionsQuotaBytes: SESSIONS_SOFT_QUOTA_BYTES,
  }
}

async function deleteKeys(store: BlobStoreLike, keys: string[]): Promise<void> {
  if (keys.length === 0) return
  await Promise.allSettled(keys.map(key => store.delete(key)))
}

export async function enforceQuota(
  store: BlobStoreLike,
  manifest: StorageManifest,
  now = Date.now(),
  reserveArtifactBytes = 0,
): Promise<QuotaEnforcementResult> {
  let expiredArtifacts = 0
  let evictedSessions = 0
  let evictedArtifacts = 0
  const reserve = nonNegInt(reserveArtifactBytes)

  const keysToDelete: string[] = []

  // 1. Purge all expired artifacts (> 7 days).
  for (const [id, entry] of Object.entries(manifest.artifacts)) {
    if (entry.expiresAt <= now) {
      for (const file of entry.files) keysToDelete.push(file.blobKey)
      delete manifest.artifacts[id]
      expiredArtifacts += 1
    }
  }

  // 2. Cap sessions + state at 200 MB using LRU eviction on sessions.
  const stats = computeQuotaStats(manifest)
  let sessionsTotalBytes = stats.sessionsTotalBytes
  let artifactsBytes = stats.artifactsBytes
  let artifactCapBytes = stats.artifactCapBytes

  if (sessionsTotalBytes > SESSIONS_SOFT_QUOTA_BYTES) {
    const oldestSessions = Object.entries(manifest.sessions)
      .sort((left, right) => left[1].updatedAt - right[1].updatedAt)
    for (const [key, entry] of oldestSessions) {
      if (sessionsTotalBytes <= SESSIONS_SOFT_QUOTA_BYTES) break
      keysToDelete.push(entry.blobKey)
      delete manifest.sessions[key]
      evictedSessions += 1
      sessionsTotalBytes = Math.max(0, sessionsTotalBytes - nonNegInt(entry.bytes))
    }
    artifactCapBytes = Math.max(0, TOTAL_SOFT_QUOTA_BYTES - sessionsTotalBytes)
  }

  // 3. Recompute dynamic artifact budget (300 MB - sessionsTotalBytes) and FIFO-evict artifacts.
  if (artifactsBytes + reserve > artifactCapBytes) {
    const oldestArtifacts = Object.entries(manifest.artifacts)
      .sort((left, right) => left[1].createdAt - right[1].createdAt)
    for (const [id, entry] of oldestArtifacts) {
      if (artifactsBytes + reserve <= artifactCapBytes) break
      for (const file of entry.files) keysToDelete.push(file.blobKey)
      delete manifest.artifacts[id]
      evictedArtifacts += 1
      artifactsBytes = Math.max(0, artifactsBytes - nonNegInt(entry.totalBytes))
    }
  }

  await deleteKeys(store, keysToDelete)

  manifest.updatedAt = now
  return {
    evictedSessions,
    evictedArtifacts,
    expiredArtifacts,
    stats: computeQuotaStats(manifest),
  }
}

export function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  if (record.code === 'QUOTA_EXCEEDED' || record.name === 'QuotaExceededError') return true
  if (record.statusCode === 413) return true
  const message = error instanceof Error ? error.message : String(error)
  return /quota exceeded/i.test(message)
}
