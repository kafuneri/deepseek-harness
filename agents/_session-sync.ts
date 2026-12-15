import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)
const SYNC_CONCURRENCY = 4
import {
  enforceQuota,
  loadManifest,
  resolveBlobStore,
  saveManifest,
  SINGLE_SESSION_MAX_BYTES,
  SINGLE_STATE_MAX_BYTES,
  toArrayBuffer,
  withManifestLock,
  type BlobStoreLike,
  type QuotaStats,
  type SessionManifestEntry,
  type StateManifestEntry,
} from './_blob-store.ts'

export type SyncedFileFingerprint = Map<string, { size: number; mtimeMs: number }>

export interface RestoreResult {
  restored: boolean
  sessionsRestored: number
  stateRestored: number
  settingsRestored: boolean
  fingerprints: SyncedFileFingerprint
}

export interface SyncResult {
  synced: boolean
  uploadedSessions: number
  uploadedState: number
  deletedSessions: number
  skippedTooLarge: number
  stats: QuotaStats | null
}

interface ScannedFile {
  relPath: string
  fpKey: string
  absPath: string
  size: number
  mtimeMs: number
}

const RESTORE_CONCURRENCY = 8

function normalizeSafeRelPath(value: string): string | null {
  const normalized = String(value || '').trim().replaceAll('\\', '/').replace(/^\.\//, '')
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) return null
  const parts = normalized.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || part.startsWith('.'))) {
    return null
  }
  return parts.join('/')
}

function isAllowedSessionRelPath(relPath: string): boolean {
  return relPath.endsWith('.jsonl.zstd') || relPath.endsWith('.jsonl')
}

function isAllowedStateRelPath(relPath: string): boolean {
  if (relPath === 'settings.yaml') return true
  if (!relPath.startsWith('storages/')) return false
  const name = relPath.slice('storages/'.length)
  return Boolean(name) && !name.includes('/') && !name.endsWith('.tmp') && name.endsWith('.json')
}

async function mapConcurrent<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next
      next += 1
      await worker(items[idx])
    }
  })
  await Promise.all(workers)
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
}

async function scanSessionFiles(sessionsRoot: string, subDir = ''): Promise<ScannedFile[]> {
  const dir = subDir ? join(sessionsRoot, subDir) : sessionsRoot
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }

  const out: ScannedFile[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const rel = subDir ? `${subDir}/${entry.name}` : entry.name
    const abs = join(sessionsRoot, rel)
    if (entry.isDirectory()) {
      out.push(...(await scanSessionFiles(sessionsRoot, rel)))
      continue
    }
    if (!entry.isFile() || !isAllowedSessionRelPath(entry.name)) continue
    try {
      const st = await stat(abs)
      out.push({
        relPath: rel,
        fpKey: `sessions/${rel}`,
        absPath: abs,
        size: st.size,
        mtimeMs: st.mtimeMs,
      })
    } catch (error) {
      if (!isEnoent(error)) throw error
    }
  }
  return out
}

async function scanStateFiles(home: string): Promise<ScannedFile[]> {
  const out: ScannedFile[] = []

  const settingsPath = join(home, 'settings.yaml')
  try {
    const st = await stat(settingsPath)
    if (st.isFile()) {
      out.push({
        relPath: 'settings.yaml',
        fpKey: 'settings.yaml',
        absPath: settingsPath,
        size: st.size,
        mtimeMs: st.mtimeMs,
      })
    }
  } catch (error) {
    if (!isEnoent(error)) throw error
  }

  const storagesDir = join(home, 'storages')
  let entries
  try {
    entries = await readdir(storagesDir, { withFileTypes: true })
  } catch (error) {
    if (isEnoent(error)) return out
    throw error
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.') || entry.name.endsWith('.tmp') || !entry.name.endsWith('.json')) {
      continue
    }
    const relPath = `storages/${entry.name}`
    const absPath = join(storagesDir, entry.name)
    try {
      const st = await stat(absPath)
      out.push({
        relPath,
        fpKey: relPath,
        absPath,
        size: st.size,
        mtimeMs: st.mtimeMs,
      })
    } catch (error) {
      if (!isEnoent(error)) throw error
    }
  }
  return out
}

function fileChanged(fingerprints: SyncedFileFingerprint, file: ScannedFile): boolean {
  const prev = fingerprints.get(file.fpKey)
  if (!prev) return true
  return prev.size !== file.size || prev.mtimeMs !== file.mtimeMs
}

export async function restoreDshHomeFromBlob(
  context: any,
  home: string,
  options?: { store?: BlobStoreLike },
): Promise<RestoreResult> {
  const fingerprints: SyncedFileFingerprint = new Map()
  const store = await resolveBlobStore(context, options?.store)
  if (!store) {
    return {
      restored: false,
      sessionsRestored: 0,
      stateRestored: 0,
      settingsRestored: false,
      fingerprints,
    }
  }

  let manifest
  try {
    manifest = await loadManifest(store)
  } catch (error) {
    console.warn('[session-sync] failed to load manifest from Blob:', error)
    return {
      restored: false,
      sessionsRestored: 0,
      stateRestored: 0,
      settingsRestored: false,
      fingerprints,
    }
  }

  let stateRestored = 0
  let settingsRestored = false
  const stateEntries: StateManifestEntry[] = Object.values(manifest.state)
  await mapConcurrent(stateEntries, RESTORE_CONCURRENCY, async entry => {
    const relPath = normalizeSafeRelPath(entry.relPath)
    if (!relPath || !isAllowedStateRelPath(relPath)) return
    try {
      const rawBuf = await store.get(entry.blobKey, { type: 'arrayBuffer', consistency: 'strong' })
      if (!rawBuf) return
      const payload = Buffer.from(rawBuf)
      const content = entry.encoding === 'gzip' ? await gunzipAsync(payload) : payload
      const target = join(home, relPath)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content)
      const st = await stat(target)
      fingerprints.set(relPath, { size: st.size, mtimeMs: st.mtimeMs })
      stateRestored += 1
      if (relPath === 'settings.yaml') settingsRestored = true
    } catch (error) {
      console.warn(`[session-sync] skipped corrupt/missing state ${relPath}:`, error)
    }
  })

  let sessionsRestored = 0
  const sessionEntries: SessionManifestEntry[] = Object.values(manifest.sessions)
  await mapConcurrent(sessionEntries, RESTORE_CONCURRENCY, async entry => {
    const relPath = normalizeSafeRelPath(entry.relPath)
    if (!relPath || !isAllowedSessionRelPath(relPath)) return
    try {
      const rawBuf = await store.get(entry.blobKey, { type: 'arrayBuffer', consistency: 'strong' })
      if (!rawBuf) return
      const payload = Buffer.from(rawBuf)
      const content = entry.encoding === 'gzip' ? await gunzipAsync(payload) : payload
      const target = join(home, 'sessions', relPath)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content)
      const st = await stat(target)
      fingerprints.set(`sessions/${relPath}`, { size: st.size, mtimeMs: st.mtimeMs })
      sessionsRestored += 1
    } catch (error) {
      console.warn(`[session-sync] skipped corrupt/missing session ${relPath}:`, error)
    }
  })

  return {
    restored: true,
    sessionsRestored,
    stateRestored,
    settingsRestored,
    fingerprints,
  }
}

export async function syncDshHomeToBlob(
  context: any,
  home: string,
  fingerprints: SyncedFileFingerprint,
  options?: { store?: BlobStoreLike; now?: number; allowDeletions?: boolean },
): Promise<SyncResult> {
  const [sessionFiles, stateFiles] = await Promise.all([
    scanSessionFiles(join(home, 'sessions')),
    scanStateFiles(home),
  ])

  const changedSessions = sessionFiles.filter(file => fileChanged(fingerprints, file))
  const changedState = stateFiles.filter(file => fileChanged(fingerprints, file))
  const activeSessionFpKeys = new Set(sessionFiles.map(file => file.fpKey))
  const deletedSessionRelPaths: string[] = []
  if (options?.allowDeletions !== false) {
    for (const fpKey of fingerprints.keys()) {
      if (!fpKey.startsWith('sessions/')) continue
      if (!activeSessionFpKeys.has(fpKey)) {
        deletedSessionRelPaths.push(fpKey.slice('sessions/'.length))
      }
    }
  }

  if (changedSessions.length === 0 && changedState.length === 0 && deletedSessionRelPaths.length === 0) {
    return {
      synced: false,
      uploadedSessions: 0,
      uploadedState: 0,
      deletedSessions: 0,
      skippedTooLarge: 0,
      stats: null,
    }
  }

  const store = await resolveBlobStore(context, options?.store)
  if (!store) {
    return {
      synced: false,
      uploadedSessions: 0,
      uploadedState: 0,
      deletedSessions: 0,
      skippedTooLarge: 0,
      stats: null,
    }
  }

  const now = options?.now ?? Date.now()
  let uploadedSessions = 0
  let uploadedState = 0
  let deletedSessions = 0
  let skippedTooLarge = 0
  const pendingStateUpdates: Array<{ relPath: string; entry: StateManifestEntry }> = []
  const pendingSessionUpdates: Array<{ relPath: string; entry: SessionManifestEntry }> = []
  const pendingFingerprints: Array<{ fpKey: string; size: number; mtimeMs: number }> = []

  await mapConcurrent(changedState, SYNC_CONCURRENCY, async file => {
    try {
      const preStat = await stat(file.absPath)
      const raw = await readFile(file.absPath)
      const gz = await gzipAsync(raw)
      if (gz.byteLength > SINGLE_STATE_MAX_BYTES) {
        console.warn(`[session-sync] state file ${file.relPath} exceeds ${SINGLE_STATE_MAX_BYTES} bytes (${gz.byteLength}), skipping`)
        skippedTooLarge += 1
        pendingFingerprints.push({ fpKey: file.fpKey, size: preStat.size, mtimeMs: preStat.mtimeMs })
        return
      }
      const blobKey = `state/${file.relPath}.gz`
      await store.set(blobKey, toArrayBuffer(gz), { cacheControl: 'no-store' })
      pendingStateUpdates.push({
        relPath: file.relPath,
        entry: {
          relPath: file.relPath,
          blobKey,
          bytes: gz.byteLength,
          updatedAt: Math.max(now, Math.round(preStat.mtimeMs)),
          encoding: 'gzip',
        },
      })
      pendingFingerprints.push({ fpKey: file.fpKey, size: preStat.size, mtimeMs: preStat.mtimeMs })
      uploadedState += 1
    } catch (error) {
      if (!isEnoent(error)) {
        console.warn(`[session-sync] failed to sync state ${file.relPath}:`, error)
      }
    }
  })

  await mapConcurrent(changedSessions, SYNC_CONCURRENCY, async file => {
    try {
      const preStat = await stat(file.absPath)
      const raw = await readFile(file.absPath)
      const isZstd = file.relPath.endsWith('.jsonl.zstd')
      const encoding: 'raw' | 'gzip' = isZstd ? 'raw' : 'gzip'
      const payload = isZstd ? raw : await gzipAsync(raw)
      if (payload.byteLength > SINGLE_SESSION_MAX_BYTES) {
        console.warn(`[session-sync] session ${file.relPath} exceeds ${SINGLE_SESSION_MAX_BYTES} bytes (${payload.byteLength}), skipping`)
        skippedTooLarge += 1
        pendingFingerprints.push({ fpKey: file.fpKey, size: preStat.size, mtimeMs: preStat.mtimeMs })
        return
      }
      const blobKey = isZstd ? `sessions/${file.relPath}` : `sessions/${file.relPath}.gz`
      await store.set(blobKey, toArrayBuffer(payload), { cacheControl: 'no-store' })
      pendingSessionUpdates.push({
        relPath: file.relPath,
        entry: {
          relPath: file.relPath,
          blobKey,
          bytes: payload.byteLength,
          updatedAt: Math.max(now, Math.round(preStat.mtimeMs)),
          encoding,
        },
      })
      pendingFingerprints.push({ fpKey: file.fpKey, size: preStat.size, mtimeMs: preStat.mtimeMs })
      uploadedSessions += 1
    } catch (error) {
      if (!isEnoent(error)) {
        console.warn(`[session-sync] failed to sync session ${file.relPath}:`, error)
      }
    }
  })

  const enforcement = await withManifestLock(async () => {
    const manifest = await loadManifest(store, now)
    for (const item of pendingStateUpdates) {
      manifest.state[item.relPath] = item.entry
    }
    for (const item of pendingSessionUpdates) {
      manifest.sessions[item.relPath] = item.entry
    }
    const deletedFpKeys: string[] = []
    for (const relPath of deletedSessionRelPaths) {
      const existing = manifest.sessions[relPath]
      if (existing) {
        try {
          await store.delete(existing.blobKey)
        } catch (error) {
          console.warn(`[session-sync] failed to delete removed session blob ${relPath}:`, error)
        }
        delete manifest.sessions[relPath]
        deletedSessions += 1
      }
      deletedFpKeys.push(`sessions/${relPath}`)
    }
    const result = await enforceQuota(store, manifest, now)
    const mutatedManifest = pendingStateUpdates.length > 0
      || pendingSessionUpdates.length > 0
      || deletedSessions > 0
      || result.expiredArtifacts > 0
      || result.evictedSessions > 0
      || result.evictedArtifacts > 0
    if (mutatedManifest) {
      await saveManifest(store, manifest)
    }
    for (const fpKey of deletedFpKeys) {
      fingerprints.delete(fpKey)
    }
    for (const fp of pendingFingerprints) {
      fingerprints.set(fp.fpKey, { size: fp.size, mtimeMs: fp.mtimeMs })
    }
    return result
  })

  return {
    synced: uploadedSessions > 0
      || uploadedState > 0
      || deletedSessions > 0
      || enforcement.expiredArtifacts > 0
      || enforcement.evictedSessions > 0
      || enforcement.evictedArtifacts > 0,
    uploadedSessions,
    uploadedState,
    deletedSessions,
    skippedTooLarge,
    stats: enforcement.stats,
  }
}
