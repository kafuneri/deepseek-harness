import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  ARTIFACT_TTL_MS,
  createEmptyManifest,
  createLocalFileBlobStore,
  enforceQuota,
  loadManifest,
  SESSIONS_SOFT_QUOTA_BYTES,
  SINGLE_ARTIFACT_FILE_MAX_BYTES,
  SINGLE_SESSION_MAX_BYTES,
  TOTAL_SOFT_QUOTA_BYTES,
  type BlobStoreLike,
} from '../agents/_blob-store.ts'
import { restoreDshHomeFromBlob, syncDshHomeToBlob, type SyncedFileFingerprint } from '../agents/_session-sync.ts'
import { publishWorkspaceArtifacts } from '../agents/_artifacts.ts'

const MB = 1024 * 1024

function createSpyMemoryBlobStore() {
  const objects = new Map<string, string | ArrayBuffer>()
  const deleted: string[] = []
  let sets = 0
  let setJsons = 0

  const store: BlobStoreLike = {
    async get(key, options = {}) {
      const val = objects.get(key)
      if (val === undefined) return null
      const type = options.type ?? 'text'
      if (type === 'json') {
        return typeof val === 'string' ? JSON.parse(val) : JSON.parse(Buffer.from(val).toString('utf8'))
      }
      if (type === 'arrayBuffer') {
        if (val instanceof ArrayBuffer) return val.slice(0)
        const buf = Buffer.from(val, 'utf8')
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
      }
      return typeof val === 'string' ? val : Buffer.from(val).toString('utf8')
    },
    async set(key, value) {
      sets += 1
      if (typeof value === 'string') {
        objects.set(key, value)
      } else if (value instanceof ArrayBuffer) {
        objects.set(key, value.slice(0))
      } else {
        throw new Error('Unexpected value type in test store')
      }
    },
    async setJSON(key, value) {
      setJsons += 1
      objects.set(key, JSON.stringify(value))
    },
    async delete(key) {
      deleted.push(key)
      objects.delete(key)
    },
  }

  return {
    store,
    objects,
    deleted,
    counts: () => ({ sets, setJsons }),
    resetCounts: () => {
      sets = 0
      setJsons = 0
      deleted.length = 0
    },
  }
}

test('enforceQuota enforces 7-day expiry, 200 MB sessions LRU, and 300 MB - sessions dynamic artifact FIFO', async () => {
  const { store, objects, deleted } = createSpyMemoryBlobStore()
  const now = 1_760_000_000_000

  // Case 1: expired artifacts purged + sessions LRU down to <= 200 MB
  const m1 = createEmptyManifest(now)
  m1.sessions['old.jsonl.zstd'] = { relPath: 'old.jsonl.zstd', blobKey: 'sessions/old.jsonl.zstd', bytes: 90 * MB, updatedAt: 100, encoding: 'raw' }
  m1.sessions['mid.jsonl.zstd'] = { relPath: 'mid.jsonl.zstd', blobKey: 'sessions/mid.jsonl.zstd', bytes: 80 * MB, updatedAt: 200, encoding: 'raw' }
  m1.sessions['new.jsonl.zstd'] = { relPath: 'new.jsonl.zstd', blobKey: 'sessions/new.jsonl.zstd', bytes: 70 * MB, updatedAt: 300, encoding: 'raw' }
  m1.state['storages/workspace.json'] = { relPath: 'storages/workspace.json', blobKey: 'state/storages/workspace.json.gz', bytes: 1 * MB, updatedAt: 400, encoding: 'gzip' }
  objects.set('sessions/old.jsonl.zstd', '1')
  objects.set('sessions/mid.jsonl.zstd', '2')
  objects.set('sessions/new.jsonl.zstd', '3')

  m1.artifacts['expired'] = {
    id: 'expired',
    createdAt: now - 8 * 24 * 3600 * 1000,
    expiresAt: now - 1000,
    totalBytes: 20 * MB,
    files: [{ relPath: 'old.pdf', blobKey: 'artifacts/expired/old.pdf', bytes: 20 * MB, contentType: 'application/pdf' }],
  }
  objects.set('artifacts/expired/old.pdf', 'exp')

  const res1 = await enforceQuota(store, m1, now)
  assert.equal(res1.expiredArtifacts, 1)
  assert.equal(res1.evictedSessions, 1)
  assert.equal(m1.sessions['old.jsonl.zstd'], undefined)
  assert.ok(m1.sessions['mid.jsonl.zstd'])
  assert.ok(m1.sessions['new.jsonl.zstd'])
  assert.equal(m1.artifacts['expired'], undefined)
  assert.ok(deleted.includes('sessions/old.jsonl.zstd'))
  assert.ok(deleted.includes('artifacts/expired/old.pdf'))
  assert.ok(res1.stats.sessionsTotalBytes <= SESSIONS_SOFT_QUOTA_BYTES)
  assert.equal(res1.stats.sessionsTotalBytes, 151 * MB)
  assert.equal(res1.stats.artifactCapBytes, TOTAL_SOFT_QUOTA_BYTES - 151 * MB)

  // Case 2: sessions = 150 MB -> dynamic artifact cap = 150 MB, FIFO-evict oldest artifact
  const m2 = createEmptyManifest(now)
  m2.sessions['s1'] = { relPath: 's1', blobKey: 'sessions/s1', bytes: 150 * MB, updatedAt: 100, encoding: 'raw' }
  m2.artifacts['a1'] = {
    id: 'a1',
    createdAt: now - 3000,
    expiresAt: now + ARTIFACT_TTL_MS,
    totalBytes: 90 * MB,
    files: [{ relPath: 'a1.bin', blobKey: 'artifacts/a1/a1.bin', bytes: 90 * MB, contentType: 'application/octet-stream' }],
  }
  m2.artifacts['a2'] = {
    id: 'a2',
    createdAt: now - 1000,
    expiresAt: now + ARTIFACT_TTL_MS,
    totalBytes: 70 * MB,
    files: [{ relPath: 'a2.bin', blobKey: 'artifacts/a2/a2.bin', bytes: 70 * MB, contentType: 'application/octet-stream' }],
  }
  const res2 = await enforceQuota(store, m2, now)
  assert.equal(res2.evictedArtifacts, 1)
  assert.equal(m2.artifacts['a1'], undefined)
  assert.ok(m2.artifacts['a2'])
  assert.equal(res2.stats.artifactCapBytes, 150 * MB)
  assert.equal(res2.stats.artifactsBytes, 70 * MB)

  // Case 3: sessions = 200 MB -> artifacts still get 100 MB floor
  const m3 = createEmptyManifest(now)
  m3.sessions['s1'] = { relPath: 's1', blobKey: 'sessions/s1', bytes: 200 * MB, updatedAt: 100, encoding: 'raw' }
  const res3 = await enforceQuota(store, m3, now)
  assert.equal(res3.stats.artifactCapBytes, 100 * MB)

  // Case 4: sessions = 5 MB -> artifacts can hold up to 295 MB without eviction
  const m4 = createEmptyManifest(now)
  m4.sessions['s1'] = { relPath: 's1', blobKey: 'sessions/s1', bytes: 5 * MB, updatedAt: 100, encoding: 'raw' }
  m4.artifacts['big'] = {
    id: 'big',
    createdAt: now - 1000,
    expiresAt: now + ARTIFACT_TTL_MS,
    totalBytes: 250 * MB,
    files: [{ relPath: 'big.mp4', blobKey: 'artifacts/big/big.mp4', bytes: 250 * MB, contentType: 'video/mp4' }],
  }
  const res4 = await enforceQuota(store, m4, now)
  assert.equal(res4.evictedArtifacts, 0)
  assert.equal(res4.stats.artifactCapBytes, 295 * MB)
  assert.equal(res4.stats.artifactsBytes, 250 * MB)
})

test('syncDshHomeToBlob & restoreDshHomeFromBlob round-trip zstd, jsonl, state, and enforce 8 MB limit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-test-'))
  const home1 = join(root, 'home1')
  const home2 = join(root, 'home2')
  const blobDir = join(root, 'blob')
  const env = { LOCAL_BLOB_DIR: blobDir }

  try {
    const sessDir = join(home1, 'sessions', '--tmp-dsh--', 'sess-1')
    const plainDir = join(home1, 'sessions', '--tmp-dsh--', 'sess-2')
    const storagesDir = join(home1, 'storages')
    await mkdir(sessDir, { recursive: true })
    await mkdir(plainDir, { recursive: true })
    await mkdir(storagesDir, { recursive: true })

    const zstdBytes = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4, 5])
    const jsonlText = '{"type":"session","id":"sess-2"}\n{"type":"message","text":"hello"}\n'
    const workspaceJson = '{"workspaces":{"ws-1":{"path":"/tmp/dsh-makers-web/dsh-admin-workspace/workspace"}}}\n'
    const settingsYaml = 'ui-theme:\n  preference: dark\n'

    await writeFile(join(sessDir, 'session.jsonl.zstd'), zstdBytes)
    await writeFile(join(plainDir, 'session.jsonl'), jsonlText)
    await writeFile(join(storagesDir, 'workspace.json'), workspaceJson)
    await writeFile(join(storagesDir, '.tmp-lock.json.tmp'), '{"temp":true}')
    await writeFile(join(home1, 'settings.yaml'), settingsYaml)

    // Oversized > 8 MB binary session file (incompressible random bytes)
    const hugeDir = join(home1, 'sessions', '--tmp-dsh--', 'sess-huge')
    await mkdir(hugeDir, { recursive: true })
    await writeFile(join(hugeDir, 'session.jsonl.zstd'), Buffer.alloc(SINGLE_SESSION_MAX_BYTES + 1024, 0xab))

    const fps: SyncedFileFingerprint = new Map()
    const sync1 = await syncDshHomeToBlob({ env }, home1, fps, { now: 1_760_000_000_000 })
    assert.equal(sync1.synced, true)
    assert.equal(sync1.uploadedSessions, 2)
    assert.equal(sync1.uploadedState, 2)
    assert.equal(sync1.skippedTooLarge, 1)

    // Unchanged files skip Blob completely (0 calls)
    const spy = createSpyMemoryBlobStore()
    const syncNoop = await syncDshHomeToBlob({ env }, home1, fps, { store: spy.store })
    assert.equal(syncNoop.synced, false)
    assert.deepEqual(spy.counts(), { sets: 0, setJsons: 0 })

    // Restore into clean home2
    const restored = await restoreDshHomeFromBlob({ env }, home2)
    assert.equal(restored.restored, true)
    assert.equal(restored.sessionsRestored, 2)
    assert.equal(restored.stateRestored, 2)
    assert.equal(restored.settingsRestored, true)

    assert.deepEqual(
      await readFile(join(home2, 'sessions', '--tmp-dsh--', 'sess-1', 'session.jsonl.zstd')),
      zstdBytes,
    )
    assert.equal(
      await readFile(join(home2, 'sessions', '--tmp-dsh--', 'sess-2', 'session.jsonl'), 'utf8'),
      jsonlText,
    )
    assert.equal(
      await readFile(join(home2, 'storages', 'workspace.json'), 'utf8'),
      workspaceJson,
    )
    assert.equal(await readFile(join(home2, 'settings.yaml'), 'utf8'), settingsYaml)

    // Syncing home2 missing another historical file (empty fingerprints) does NOT delete remote manifest entries
    const store = createLocalFileBlobStore(blobDir)
    const manifestBefore = await loadManifest(store)
    assert.ok(manifestBefore.sessions['--tmp-dsh--/sess-1/session.jsonl.zstd'])
    assert.equal(manifestBefore.state['storages/.tmp-lock.json.tmp'], undefined)

    // Reverse deletion: after restore/sync, removing a session file locally also removes it from Blob
    const { unlink } = await import('node:fs/promises')
    await unlink(join(home2, 'sessions', '--tmp-dsh--', 'sess-1', 'session.jsonl.zstd'))
    const delSync = await syncDshHomeToBlob({ env }, home2, restored.fingerprints, { now: 1_760_000_005_000 })
    assert.equal(delSync.synced, true)
    assert.equal(delSync.deletedSessions, 1)
    const manifestAfterDel = await loadManifest(store)
    assert.equal(manifestAfterDel.sessions['--tmp-dsh--/sess-1/session.jsonl.zstd'], undefined)
    assert.ok(manifestAfterDel.sessions['--tmp-dsh--/sess-2/session.jsonl'])
    assert.equal(await store.get('sessions/--tmp-dsh--/sess-1/session.jsonl.zstd'), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('concurrent publishWorkspaceArtifacts and syncDshHomeToBlob do not overwrite each other in manifest.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-manifest-race-'))
  const home = join(root, 'home')
  try {
    const sessDir = join(home, 'sessions', '--tmp-dsh--', 'sess-race')
    await mkdir(sessDir, { recursive: true })
    await writeFile(join(sessDir, 'session.jsonl'), '{"type":"message","text":"race"}\n')

    const { store: memStore } = createSpyMemoryBlobStore()
    const slowStore: BlobStoreLike = {
      ...memStore,
      async set(key, value, opts) {
        if (key.startsWith('sessions/')) await new Promise(r => setTimeout(r, 40))
        return memStore.set(key, value, opts)
      },
      async createUploadUrl(key) {
        return { key, url: `https://cos.example.com/${key}`, expiresAt: 9_999_999_999 }
      },
    }

    const artifactCtx = {
      env: {},
      request: { url: 'https://dsh.example.com/api/mcp', headers: {} },
      sandbox: {
        files: { makeDir: async () => {}, read: async () => '', write: async () => {} },
        commands: {
          run: async (cmd: string) => {
            if (cmd.startsWith('find . -mindepth 1')) return { exitCode: 0, stdout: 'report.pdf\n', stderr: '' }
            if (cmd.startsWith('find ')) return { exitCode: 0, stdout: '128\t./report.pdf\n0\t./empty.keep\n', stderr: '' }
            if (cmd.startsWith('curl -sS')) {
              await new Promise(r => setTimeout(r, 60))
              return { exitCode: 0, stdout: 'HTTP_STATUS:200\nCURL_EXIT:0\n', stderr: '' }
            }
            return { exitCode: 0, stdout: '', stderr: '' }
          },
        },
      },
    }

    const fps: SyncedFileFingerprint = new Map()
    const [pubRes, syncRes] = await Promise.all([
      publishWorkspaceArtifacts(artifactCtx, 'dsh-admin-workspace', { path: '.', title: '并发不覆盖' }, { store: slowStore, now: 1_760_000_010_000 }),
      syncDshHomeToBlob({}, home, fps, { store: slowStore, now: 1_760_000_010_000 }),
    ])
    assert.deepEqual(pubRes.skippedEmptyFiles, ['empty.keep'])
    assert.equal(pubRes.files.length, 1)
    assert.equal(syncRes.uploadedSessions, 1)

    const finalManifest = await loadManifest(slowStore)
    assert.ok(finalManifest.artifacts[pubRes.id], 'artifact entry must not be lost')
    assert.ok(finalManifest.sessions['--tmp-dsh--/sess-race/session.jsonl'], 'session entry must not be lost')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('publishWorkspaceArtifacts supports presigned URL upload, redacts errors, enforces 23 MB & traversal limits, and works with fallback store', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-artifacts-pub-'))
  const blobDir = join(root, 'blob')
  try {
    const store = createLocalFileBlobStore(blobDir)
    const commandsRun: string[] = []
    const sandboxFiles = new Map<string, string>([
      ['index.html', '<html><body>你好</body></html>'],
      ['demo.mp4', Buffer.from('FAKE_MP4_DATA').toString('base64')],
    ])

    const makeMockContext = (
      mode: 'presigned-ok' | 'presigned-fail' | 'curl-exit-fail' | 'fallback-ok' | 'too-big' | 'empty-list',
    ) => ({
      env: {},
      request: {
        url: 'http://local/api/mcp',
        headers: {
          'x-forwarded-host': 'dsh.example.com',
          'x-forwarded-proto': 'https',
        },
      },
      sandbox: {
        files: {
          makeDir: async () => {},
          read: async (p: string) => sandboxFiles.get(p.split('/').pop() || '') || '',
          write: async () => {},
        },
        commands: {
          run: async (cmd: string) => {
            commandsRun.push(cmd)
            if (cmd.startsWith('find . -mindepth 1')) {
              return { exitCode: 0, stdout: 'index.html\n', stderr: '' }
            }
            if (cmd.startsWith('find ')) {
              assert.ok(cmd.includes("-printf '%s\\t%p\\n'"), `Expected find -printf in command: ${cmd}`)
              if (mode === 'empty-list') return { exitCode: 0, stdout: '', stderr: '' }
              if (mode === 'too-big') {
                return {
                  exitCode: 0,
                  stdout: `${SINGLE_ARTIFACT_FILE_MAX_BYTES + 1}\t./giant.bin\n`,
                  stderr: '',
                }
              }
              return {
                exitCode: 0,
                stdout: '120\t./index.html\n2048\t./demo.mp4\n',
                stderr: '',
              }
            }
            if (cmd.startsWith('curl -sS')) {
              if (mode === 'presigned-fail') {
                return {
                  exitCode: 0,
                  stdout: '<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error> https://cos.example.com/put?q-signature=SECRET123\nHTTP_STATUS:403\nCURL_EXIT:0\n',
                  stderr: '',
                }
              }
              if (mode === 'curl-exit-fail') {
                return {
                  exitCode: 0,
                  stdout: 'curl: (22) HTTP error on https://cos.example.com/put?q-signature=SECRET123\nHTTP_STATUS:000\nCURL_EXIT:22\n',
                  stderr: '',
                }
              }
              return { exitCode: 0, stdout: 'HTTP_STATUS:200\nCURL_EXIT:0\n', stderr: '' }
            }
            if (cmd.startsWith('base64 ')) {
              if (cmd.includes('index.html')) {
                return {
                  exitCode: 0,
                  stdout: Buffer.from('<html><body>你好</body></html>').toString('base64'),
                  stderr: '',
                }
              }
              return {
                exitCode: 0,
                stdout: Buffer.from('FAKE_MP4_DATA').toString('base64'),
                stderr: '',
              }
            }
            return { exitCode: 0, stdout: '', stderr: '' }
          },
        },
      },
    })

    // 1. Presigned URL path
    const presignedStore: BlobStoreLike = {
      ...store,
      async createUploadUrl(key, opts) {
        return {
          key,
          url: `https://cos.example.com/${key}?q-signature=SECRET123&ct=${encodeURIComponent(opts?.contentType || '')}`,
          expiresAt: Math.floor(Date.now() / 1000) + 600,
        }
      },
    }
    const now = 1_760_000_000_000
    const res = await publishWorkspaceArtifacts(
      makeMockContext('presigned-ok'),
      'dsh-admin-workspace',
      { path: '.', title: '多模态实测报告' },
      { store: presignedStore, now },
    )
    assert.equal(res.ok, true)
    assert.equal(res.ttlDays, 7)
    assert.equal(res.expiresAt, new Date(now + ARTIFACT_TTL_MS).toISOString())
    assert.equal(res.url, `https://dsh.example.com/artifacts/${res.id}/index.html`)
    assert.equal(res.indexUrl, `https://dsh.example.com/artifacts/${res.id}/`)
    assert.equal(res.files.length, 2)
    assert.ok(commandsRun.some(c => c.includes('curl -sS') && c.includes("-T 'demo.mp4'") && c.includes("Content-Type: video/mp4")))

    // 2. Presigned URL failure (403 & non-zero curl exit) redacts signed URL
    await assert.rejects(
      () => publishWorkspaceArtifacts(
        makeMockContext('presigned-fail'),
        'dsh-admin-workspace',
        { path: '.' },
        { store: presignedStore, now: now + 1000 },
      ),
      err => {
        const msg = err instanceof Error ? err.message : String(err)
        assert.doesNotMatch(msg, /SECRET123/)
        assert.match(msg, /AccessDenied/)
        return true
      },
    )

    await assert.rejects(
      () => publishWorkspaceArtifacts(
        makeMockContext('curl-exit-fail'),
        'dsh-admin-workspace',
        { path: '.' },
        { store: presignedStore, now: now + 1500 },
      ),
      err => {
        const msg = err instanceof Error ? err.message : String(err)
        assert.doesNotMatch(msg, /SECRET123/)
        assert.match(msg, /curl: \(22\)/)
        return true
      },
    )

    // 3. Fallback store (without createUploadUrl) writes actual bytes
    const fallbackRes = await publishWorkspaceArtifacts(
      makeMockContext('fallback-ok'),
      'dsh-admin-workspace',
      { paths: ['demo.mp4'], title: '测试视频' },
      { store, now: now + 2000 },
    )
    assert.equal(fallbackRes.files.length, 2)
    const savedMp4 = await store.get(`artifacts/${fallbackRes.id}/demo.mp4`, { type: 'arrayBuffer', consistency: 'strong' })
    assert.equal(Buffer.from(savedMp4).toString('utf8'), 'FAKE_MP4_DATA')

    // 4. Rejects > 23 MB file and path traversal
    await assert.rejects(
      () => publishWorkspaceArtifacts(makeMockContext('too-big'), 'dsh-admin-workspace', { path: '.' }, { store }),
      /23 MB/,
    )
    await assert.rejects(
      () => publishWorkspaceArtifacts(makeMockContext('fallback-ok'), 'dsh-admin-workspace', { path: '../etc/passwd' }, { store }),
      /Invalid artifact path/,
    )

    // 5. Real filesystem find test (catches shell/format escape regressions like stat -c \t)
    const realWs = join(root, 'real-ws')
    await mkdir(join(realWs, 'sub'), { recursive: true })
    await writeFile(join(realWs, 'blob-test.bin'), Buffer.from('REAL_BIN_BYTES'))
    await writeFile(join(realWs, 'sub', 'chart.png'), Buffer.from('REAL_PNG'))
    const realCtx = {
      env: {},
      request: { url: 'https://dsh.example.com/api/mcp', headers: {} },
      sandbox: {
        files: {
          makeDir: async () => {},
          read: async (p: string) => readFile(join(realWs, p.split('/workspace/')[1] || ''), 'utf8'),
          write: async () => {},
        },
        commands: {
          run: async (cmd: string, opts: { cwd?: string } = {}) => {
            if (cmd.startsWith('find . -mindepth 1')) {
              return { exitCode: 0, stdout: 'blob-test.bin\n', stderr: '' }
            }
            const stdout = execSync(cmd, { cwd: realWs, encoding: 'utf8' })
            return { exitCode: 0, stdout, stderr: '' }
          },
        },
      },
    }
    const realRes = await publishWorkspaceArtifacts(
      realCtx,
      'dsh-admin-workspace',
      { path: 'blob-test.bin', title: 'Real find test' },
      { store, now: now + 3000 },
    )
    assert.equal(realRes.files.length, 1)
    assert.equal(realRes.files[0].path, 'blob-test.bin')
    assert.equal(realRes.files[0].bytes, 14)
    const realSaved = await store.get(`artifacts/${realRes.id}/blob-test.bin`, { type: 'arrayBuffer', consistency: 'strong' })
    assert.equal(Buffer.from(realSaved).toString('utf8'), 'REAL_BIN_BYTES')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('fixed cross-device workspace conversation id is wired into prepared HTML and build script', async () => {
  const [rootHtml, publicHtml, publicDshHtml, prepScript] = await Promise.all([
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../public/dsh.html', import.meta.url), 'utf8'),
    readFile(new URL('../scripts/prepare-dsh-web.mjs', import.meta.url), 'utf8'),
  ])
  for (const content of [rootHtml, publicHtml, publicDshHtml, prepScript]) {
    assert.match(content, /dsh-admin-workspace/)
    assert.doesNotMatch(content, /crypto\.randomUUID\(\)/)
  }
})

test('session-sync keeps fingerprints clean on saveManifest failure and local store rejects dot key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-err-'))
  const home = join(root, 'home')
  try {
    const localStore = createLocalFileBlobStore(join(root, 'blob'))
    await assert.rejects(localStore.get('.'), /Invalid local blob key/)

    const sessDir = join(home, 'sessions', '--tmp-dsh--', 's1')
    await mkdir(sessDir, { recursive: true })
    await writeFile(join(sessDir, 'a.jsonl'), '{"ok":1}\n')

    const objects = new Map<string, string | ArrayBuffer>()
    let failManifestWrite = true
    const flakyStore: BlobStoreLike = {
      async get(key, opts = {}) {
        const val = objects.get(key)
        if (val === undefined) return null
        if (opts.type === 'json') return typeof val === 'string' ? JSON.parse(val) : JSON.parse(Buffer.from(val).toString('utf8'))
        return val
      },
      async set(key, value) { objects.set(key, value) },
      async setJSON(key, value) {
        if (failManifestWrite) throw new Error('Transient Blob failure')
        objects.set(key, JSON.stringify(value))
      },
      async delete(key) { objects.delete(key) },
      async list() { return { blobs: [], hasMore: false } },
    }

    const fps: SyncedFileFingerprint = new Map()
    await assert.rejects(syncDshHomeToBlob({}, home, fps, { store: flakyStore }), /Transient Blob failure/)
    assert.equal(fps.size, 0, 'fingerprints must not be recorded before saveManifest succeeds')

    failManifestWrite = false
    const retry = await syncDshHomeToBlob({}, home, fps, { store: flakyStore })
    assert.equal(retry.uploadedSessions, 1)
    assert.equal(fps.size, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
