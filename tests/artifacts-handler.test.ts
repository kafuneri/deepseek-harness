import assert from 'node:assert/strict'
import test from 'node:test'
import { handleArtifactDownload } from '../agents/api/artifact.ts'
import { EDGE_RANGE_MAX_BYTES, handleArtifactsRequest } from '../edge-functions/lib/artifacts-handler.js'
import { COOKIE_NAME, resolveSessionSecret, signSessionJwt } from '../middleware.js'

const MB = 1024 * 1024

function createMockBlobStore(initial = new Map<string, string | Uint8Array>()) {
  const data = new Map<string, string | Uint8Array>(initial)
  return {
    data,
    store: {
      async get(key: string, options: { type?: string } = {}) {
        const raw = data.get(key)
        if (raw === undefined) return null
        if (options.type === 'json') {
          const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')
          return JSON.parse(text)
        }
        if (options.type === 'arrayBuffer') {
          const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw)
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
        }
        if (options.type === 'stream') {
          const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : new Uint8Array(raw)
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes)
              controller.close()
            },
          })
        }
        return typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')
      },
      async getMetadata(key: string) {
        return data.has(key) ? {} : null
      },
      async setJSON(key: string, value: unknown) {
        data.set(key, JSON.stringify(value))
      },
      async delete(key: string) {
        data.delete(key)
      },
    },
  }
}

test('artifacts handler enforces fail-closed 503 and 401 auth and accepts JWT cookie or Bearer', async () => {
  const { store } = createMockBlobStore()
  const env = { ADMIN_PASSWORD: 'test-password', ADMIN_SESSION_SECRET: 'test-secret' }
  const now = 1_760_000_000_000

  const res503 = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/'), env: {} },
    () => store,
    now,
  )
  assert.equal(res503.status, 503)

  const res401 = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/'), env },
    () => store,
    now,
  )
  assert.equal(res401.status, 401)

  const secret = await resolveSessionSecret(env)
  const jwt = await signSessionJwt(secret, 3600)
  const resCookie = await handleArtifactsRequest(
    {
      request: new Request('https://example.com/artifacts/?format=json', {
        headers: { cookie: `${COOKIE_NAME}=${jwt}` },
      }),
      env,
    },
    () => store,
  )
  assert.equal(resCookie.status, 200)
  const body = await resCookie.json()
  assert.equal(body.quota.totalQuotaBytes, 300 * MB)
  assert.deepEqual(body.artifacts, [])

  const resBearer = await handleArtifactsRequest(
    {
      request: new Request('https://example.com/artifacts/', {
        headers: { authorization: 'Bearer test-password' },
      }),
      env,
    },
    () => store,
  )
  assert.equal(resBearer.status, 200)
  assert.match(await resBearer.text(), /持久化产物仓库/)
})

test('artifacts handler serves bundle redirects, index.html, directory listing, Range, downloads, expiry, and DELETE', async () => {
  const env = { ADMIN_PASSWORD: 'test-password', ADMIN_SESSION_SECRET: 'test-secret' }
  const now = 1_760_000_000_000
  const videoBytes = Buffer.from('0123456789ABCDEFGHIJ')

  const manifest = {
    version: 1,
    updatedAt: now,
    sessions: {
      s1: { relPath: 's1', blobKey: 'sessions/s1', bytes: 50 * MB, updatedAt: now, encoding: 'raw' },
    },
    state: {},
    artifacts: {
      '20261213-100000-aa11bb': {
        id: '20261213-100000-aa11bb',
        createdAt: now - 1000,
        expiresAt: now + 6 * 24 * 3600 * 1000,
        totalBytes: 120 + videoBytes.byteLength,
        title: '实测报告',
        entry: 'index.html',
        files: [
          { relPath: 'index.html', blobKey: 'artifacts/20261213-100000-aa11bb/index.html', bytes: 29, contentType: 'text/html; charset=utf-8' },
          { relPath: 'demo.mp4', blobKey: 'artifacts/20261213-100000-aa11bb/demo.mp4', bytes: videoBytes.byteLength, contentType: 'video/mp4' },
        ],
      },
      '20261213-100001-cc22dd': {
        id: '20261213-100001-cc22dd',
        createdAt: now - 2000,
        expiresAt: now + 5 * 24 * 3600 * 1000,
        totalBytes: 9,
        title: '纯文件包',
        files: [
          { relPath: 'report.pdf', blobKey: 'artifacts/20261213-100001-cc22dd/report.pdf', bytes: 9, contentType: 'application/pdf' },
        ],
      },
      '20261201-000000-expired': {
        id: '20261201-000000-expired',
        createdAt: now - 10 * 24 * 3600 * 1000,
        expiresAt: now - 1000,
        totalBytes: 5,
        files: [
          { relPath: 'old.txt', blobKey: 'artifacts/20261201-000000-expired/old.txt', bytes: 5, contentType: 'text/plain; charset=utf-8' },
        ],
      },
    },
  }

  const { data, store } = createMockBlobStore(new Map<string, string | Uint8Array>([
    ['manifest.json', JSON.stringify(manifest)],
    ['artifacts/20261213-100000-aa11bb/index.html', '<h1>Artifact Report</h1>'],
    ['artifacts/20261213-100000-aa11bb/demo.mp4', videoBytes],
    ['artifacts/20261213-100001-cc22dd/report.pdf', '%PDF-1.4\n'],
    ['artifacts/20261201-000000-expired/old.txt', 'stale'],
  ]))

  const authHeaders = { authorization: 'Bearer test-password' }

  // Bundle without trailing slash -> 302 redirect
  const redirectRes = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/20261213-100000-aa11bb', { headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(redirectRes.status, 302)
  assert.equal(redirectRes.headers.get('location'), '/artifacts/20261213-100000-aa11bb/')

  // Bundle with index.html serves HTML directly
  const indexRes = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/20261213-100000-aa11bb/', { headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(indexRes.status, 200)
  assert.match(indexRes.headers.get('content-type') || '', /text\/html/)
  assert.equal(await indexRes.text(), '<h1>Artifact Report</h1>')

  // Bundle without index.html generates directory listing page
  const dirRes = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/20261213-100001-cc22dd/', { headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(dirRes.status, 200)
  const dirHtml = await dirRes.text()
  assert.match(dirHtml, /纯文件包/)
  assert.match(dirHtml, /report\.pdf\?download=1/)

  // Range request on demo.mp4 -> 206 Partial Content
  const rangeRes = await handleArtifactsRequest(
    {
      request: new Request('https://example.com/artifacts/20261213-100000-aa11bb/demo.mp4', {
        headers: { ...authHeaders, range: 'bytes=0-9' },
      }),
      env,
    },
    () => store,
    now,
  )
  assert.equal(rangeRes.status, 206)
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-9/${videoBytes.byteLength}`)
  assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes')
  assert.equal(await rangeRes.text(), '0123456789')

  // Out-of-bounds Range -> 416
  const badRangeRes = await handleArtifactsRequest(
    {
      request: new Request('https://example.com/artifacts/20261213-100000-aa11bb/demo.mp4', {
        headers: { ...authHeaders, range: 'bytes=999-1005' },
      }),
      env,
    },
    () => store,
    now,
  )
  assert.equal(badRangeRes.status, 416)

  // ?download=1 sets Content-Disposition attachment, HEAD returns empty body
  const dlRes = await handleArtifactsRequest(
    {
      request: new Request('https://example.com/artifacts/20261213-100001-cc22dd/report.pdf?download=1', {
        method: 'HEAD',
        headers: authHeaders,
      }),
      env,
    },
    () => store,
    now,
  )
  assert.equal(dlRes.status, 200)
  assert.match(dlRes.headers.get('content-disposition') || '', /attachment; filename="report\.pdf"/)
  assert.equal(dlRes.headers.get('content-length'), '9')
  assert.equal(await dlRes.text(), '')

  // Expired artifact returns 404
  const expRes = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/20261201-000000-expired/old.txt', { headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(expRes.status, 404)

  // Path traversal rejected with 400
  const travRes = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/20261213-100000-aa11bb/%2e%2e/manifest.json', { headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(travRes.status, 400)

  // DELETE removes files from Blob & manifest
  const delRes = await handleArtifactsRequest(
    {
      request: new Request('https://example.com/artifacts/20261213-100000-aa11bb', {
        method: 'DELETE',
        headers: authHeaders,
      }),
      env,
    },
    () => store,
    now,
  )
  assert.equal(delRes.status, 200)
  assert.deepEqual(await delRes.json(), { ok: true, id: '20261213-100000-aa11bb' })
  assert.equal(data.has('artifacts/20261213-100000-aa11bb/index.html'), false)
  assert.equal(data.has('artifacts/20261213-100000-aa11bb/demo.mp4'), false)

  const afterDelGet = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/20261213-100000-aa11bb/', { headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(afterDelGet.status, 404)
})

test('edge artifacts handler streams large files (> EDGE_RANGE_MAX_BYTES) via type:stream without arrayBuffer, uses getMetadata on HEAD, and returns JSON 500 on unexpected errors', async () => {
  const env = { ADMIN_PASSWORD: 'test-password', ADMIN_SESSION_SECRET: 'test-secret' }
  const now = 1_760_000_000_000
  const largeSize = 20 * MB
  assert.ok(largeSize > EDGE_RANGE_MAX_BYTES)
  const getCalls: Array<{ key: string; options: Record<string, unknown> }> = []
  const metaCalls: string[] = []
  const streamChunk = new TextEncoder().encode('streamed-20mb-payload')

  const manifest = {
    version: 1,
    updatedAt: now,
    sessions: {},
    state: {},
    artifacts: {
      '20261213-025200-large1': {
        id: '20261213-025200-large1',
        createdAt: now - 1000,
        expiresAt: now + 7 * 24 * 3600 * 1000,
        totalBytes: largeSize,
        files: [
          {
            relPath: 'blob-20mb-test.bin',
            blobKey: 'artifacts/20261213-025200-large1/blob-20mb-test.bin',
            bytes: largeSize,
            contentType: 'application/octet-stream',
          },
        ],
      },
    },
  }

  const spyStore = {
    async get(key: string, options: Record<string, unknown> = {}) {
      getCalls.push({ key, options })
      if (key === 'manifest.json') return manifest
      if (options.type !== 'stream') {
        throw new Error(`Expected type:'stream' for large blob read, got ${String(options.type)}`)
      }
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(streamChunk)
          controller.close()
        },
      })
    },
    async getMetadata(key: string) {
      metaCalls.push(key)
      return {}
    },
    async setJSON() {},
    async delete() {},
  }

  const authHeaders = { authorization: 'Bearer test-password' }

  // Full GET on 20 MiB file -> 200 direct stream with Accept-Ranges: none and attachment header
  const streamRes = await handleArtifactsRequest(
    {
      request: new Request(
        'https://example.com/artifacts/20261213-025200-large1/blob-20mb-test.bin?download=1',
        { headers: authHeaders },
      ),
      env,
    },
    () => spyStore,
    now,
  )
  assert.equal(streamRes.status, 200)
  assert.equal(streamRes.headers.get('accept-ranges'), 'none')
  assert.equal(streamRes.headers.get('content-length'), String(largeSize))
  assert.match(streamRes.headers.get('content-disposition') || '', /attachment; filename="blob-20mb-test\.bin"/)
  assert.deepEqual(new Uint8Array(await streamRes.arrayBuffer()), streamChunk)
  assert.deepEqual(getCalls, [
    { key: 'manifest.json', options: { type: 'json', consistency: 'strong' } },
    {
      key: 'artifacts/20261213-025200-large1/blob-20mb-test.bin',
      options: { type: 'stream', consistency: 'strong' },
    },
  ])

  // HEAD on 20 MiB file -> uses getMetadata, never calls store.get for blob body
  getCalls.length = 0
  metaCalls.length = 0
  const headRes = await handleArtifactsRequest(
    {
      request: new Request(
        'https://example.com/artifacts/20261213-025200-large1/blob-20mb-test.bin?download=1',
        { method: 'HEAD', headers: authHeaders },
      ),
      env,
    },
    () => spyStore,
    now,
  )
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('accept-ranges'), 'none')
  assert.equal(headRes.headers.get('content-length'), String(largeSize))
  assert.equal(await headRes.text(), '')
  assert.deepEqual(metaCalls, ['artifacts/20261213-025200-large1/blob-20mb-test.bin'])
  assert.deepEqual(getCalls, [
    { key: 'manifest.json', options: { type: 'json', consistency: 'strong' } },
  ])

  // Range request on > EDGE_RANGE_MAX_BYTES file falls back to 200 OK full stream (never arrayBuffer)
  getCalls.length = 0
  const rangeFallbackRes = await handleArtifactsRequest(
    {
      request: new Request(
        'https://example.com/artifacts/20261213-025200-large1/blob-20mb-test.bin',
        { headers: { ...authHeaders, range: 'bytes=0-1023' } },
      ),
      env,
    },
    () => spyStore,
    now,
  )
  assert.equal(rangeFallbackRes.status, 200)
  assert.equal(rangeFallbackRes.headers.get('accept-ranges'), 'none')
  assert.deepEqual(new Uint8Array(await rangeFallbackRes.arrayBuffer()), streamChunk)
  assert.deepEqual(getCalls, [
    { key: 'manifest.json', options: { type: 'json', consistency: 'strong' } },
    {
      key: 'artifacts/20261213-025200-large1/blob-20mb-test.bin',
      options: { type: 'stream', consistency: 'strong' },
    },
  ])

  const brokenStore = {
    async get() {
      throw new Error('COS timeout https://secret.example.com/sign')
    },
    async setJSON() {},
    async delete() {},
  }
  const errRes = await handleArtifactsRequest(
    {
      request: new Request('https://example.com/artifacts/', { headers: authHeaders }),
      env,
    },
    () => brokenStore,
    now,
  )
  assert.equal(errRes.status, 500)
  const errJson = await errRes.json()
  assert.equal(errJson.error, 'artifact_handler_error')
  assert.doesNotMatch(errJson.detail, /secret\.example\.com/)
})

test('agents/api/artifact streams multi-chunk binary payloads, enforces auth, and supports Range and HEAD', async () => {
  const env = { ADMIN_PASSWORD: 'test-password', ADMIN_SESSION_SECRET: 'test-secret' }
  const now = 1_760_000_000_000
  const payloadBytes = new Uint8Array(600_000)
  for (let i = 0; i < payloadBytes.length; i += 1) {
    payloadBytes[i] = (i * 31 + 7) & 0xff
  }

  const manifest = {
    version: 1,
    updatedAt: now,
    sessions: {},
    state: {},
    artifacts: {
      '20261213-025200-7746de': {
        id: '20261213-025200-7746de',
        createdAt: now - 1000,
        expiresAt: now + 7 * 24 * 3600 * 1000,
        totalBytes: payloadBytes.byteLength,
        files: [
          {
            relPath: 'blob-20mb-test.bin',
            blobKey: 'artifacts/20261213-025200-7746de/blob-20mb-test.bin',
            bytes: payloadBytes.byteLength,
            contentType: 'application/octet-stream',
          },
        ],
      },
      '20261201-000000-expired': {
        id: '20261201-000000-expired',
        createdAt: now - 10 * 24 * 3600 * 1000,
        expiresAt: now - 1000,
        totalBytes: 4,
        files: [
          {
            relPath: 'old.bin',
            blobKey: 'artifacts/20261201-000000-expired/old.bin',
            bytes: 4,
            contentType: 'application/octet-stream',
          },
        ],
      },
    },
  }

  const { store } = createMockBlobStore(new Map<string, string | Uint8Array>([
    ['manifest.json', JSON.stringify(manifest)],
    ['artifacts/20261213-025200-7746de/blob-20mb-test.bin', payloadBytes],
    ['artifacts/20261201-000000-expired/old.bin', new Uint8Array([1, 2, 3, 4])],
  ]))

  const baseUrl = 'https://example.com/api/artifact?id=20261213-025200-7746de&path=blob-20mb-test.bin'

  // Auth checks: 503 & 401
  const res503 = await handleArtifactDownload(
    { request: { method: 'GET', url: baseUrl, headers: {} }, env: {} },
    { store: store as any, now },
  )
  assert.equal(res503.status, 503)

  const res401 = await handleArtifactDownload(
    { request: { method: 'GET', url: baseUrl, headers: {} }, env },
    { store: store as any, now },
  )
  assert.equal(res401.status, 401)

  // Cookie auth + multi-chunk GET stream (> 256 KB) + ?download=1 + query fallback
  const agentGetCalls: Array<{ key: string; options: Record<string, unknown> }> = []
  const agentMetaCalls: string[] = []
  const trackedStore = {
    async get(key: string, options: Record<string, unknown> = {}) {
      agentGetCalls.push({ key, options })
      return store.get(key, options)
    },
    async getMetadata(key: string) {
      agentMetaCalls.push(key)
      return store.getMetadata(key)
    },
    setJSON: store.setJSON,
    delete: store.delete,
  }

  const secret = await resolveSessionSecret(env)
  const jwt = await signSessionJwt(secret, 3600)
  const getRes = await handleArtifactDownload(
    {
      request: {
        method: 'GET',
        url: '/api/artifact',
        query: { id: '20261213-025200-7746de', path: 'blob-20mb-test.bin', download: '1' },
        headers: { cookie: `${COOKIE_NAME}=${jwt}` },
      },
      env,
    },
    { store: trackedStore as any, now },
  )
  assert.equal(getRes.status, 200)
  assert.equal(getRes.headers.get('x-content-type-stream'), 'true')
  assert.equal(getRes.headers.get('content-length'), null)
  assert.equal(getRes.headers.get('x-artifact-size'), String(payloadBytes.byteLength))
  assert.match(getRes.headers.get('content-disposition') || '', /attachment; filename="blob-20mb-test\.bin"/)
  const streamed = new Uint8Array(await getRes.arrayBuffer())
  assert.deepEqual(streamed, payloadBytes)
  assert.deepEqual(agentGetCalls, [
    { key: 'manifest.json', options: { type: 'json', consistency: 'strong' } },
    {
      key: 'artifacts/20261213-025200-7746de/blob-20mb-test.bin',
      options: { type: 'stream', consistency: 'strong' },
    },
  ])

  // Bearer auth + Range 206
  const rangeRes = await handleArtifactDownload(
    {
      request: {
        method: 'GET',
        url: baseUrl,
        headers: { authorization: 'Bearer test-password', range: 'bytes=0-9' },
      },
      env,
    },
    { store: store as any, now },
  )
  assert.equal(rangeRes.status, 206)
  assert.equal(rangeRes.headers.get('x-content-type-stream'), 'true')
  assert.equal(rangeRes.headers.get('content-length'), null)
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-9/${payloadBytes.byteLength}`)
  assert.deepEqual(new Uint8Array(await rangeRes.arrayBuffer()), payloadBytes.subarray(0, 10))

  // Out-of-bounds Range -> 416
  const badRangeRes = await handleArtifactDownload(
    {
      request: {
        method: 'GET',
        url: baseUrl,
        headers: { authorization: 'Bearer test-password', range: 'bytes=9999999-10000000' },
      },
      env,
    },
    { store: store as any, now },
  )
  assert.equal(badRangeRes.status, 416)

  // HEAD returns empty body + X-Artifact-Size using getMetadata without reading blob body
  agentGetCalls.length = 0
  agentMetaCalls.length = 0
  const headRes = await handleArtifactDownload(
    {
      request: {
        method: 'HEAD',
        url: baseUrl,
        headers: { authorization: 'Bearer test-password' },
      },
      env,
    },
    { store: trackedStore as any, now },
  )
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('x-artifact-size'), String(payloadBytes.byteLength))
  assert.equal(await headRes.text(), '')
  assert.deepEqual(agentMetaCalls, ['artifacts/20261213-025200-7746de/blob-20mb-test.bin'])
  assert.deepEqual(agentGetCalls, [
    { key: 'manifest.json', options: { type: 'json', consistency: 'strong' } },
  ])

  // Expired -> 404, traversal -> 400
  const expRes = await handleArtifactDownload(
    {
      request: {
        method: 'GET',
        url: 'https://example.com/api/artifact?id=20261201-000000-expired&path=old.bin',
        headers: { authorization: 'Bearer test-password' },
      },
      env,
    },
    { store: store as any, now },
  )
  assert.equal(expRes.status, 404)

  const travRes = await handleArtifactDownload(
    {
      request: {
        method: 'GET',
        url: 'https://example.com/api/artifact?id=20261213-025200-7746de&path=../secret',
        headers: { authorization: 'Bearer test-password' },
      },
      env,
    },
    { store: store as any, now },
  )
  assert.equal(travRes.status, 400)
})

test('artifacts JSON status returns session/state counts and sanitized gateway summary without leaking secrets', async () => {
  const now = 1_760_000_000_000
  const manifest = {
    version: 1,
    updatedAt: now,
    sessions: {
      s1: { relPath: 's1', blobKey: 'sessions/s1', bytes: 1024, updatedAt: now, encoding: 'raw' },
      s2: { relPath: 's2', blobKey: 'sessions/s2', bytes: 2048, updatedAt: now, encoding: 'gzip' },
    },
    state: {
      settings: { relPath: 'settings.yaml', blobKey: 'state/settings.yaml', bytes: 512, updatedAt: now, encoding: 'raw' },
    },
    artifacts: {},
  }
  const { store } = createMockBlobStore(new Map<string, string | Uint8Array>([
    ['manifest.json', JSON.stringify(manifest)],
  ]))

  const configuredEnv = {
    ADMIN_PASSWORD: 'test-password',
    ADMIN_SESSION_SECRET: 'test-secret',
    AI_GATEWAY_BASE_URL: 'https://user:pass@api-maas.teleai.com.cn/v1?token=leak',
    AI_GATEWAY_API_KEY: 'sk-super-secret-value',
    AI_GATEWAY_MODEL: 'Xing4.1-Preview, deepseek-ai/DeepSeek-V3:think, , Xing4.1-Preview',
  }
  const configuredRes = await handleArtifactsRequest(
    {
      request: new Request('https://example.com/artifacts/?format=json', {
        headers: { authorization: 'Bearer test-password' },
      }),
      env: configuredEnv,
    },
    () => store,
    now,
  )
  assert.equal(configuredRes.status, 200)
  const rawText = await configuredRes.text()
  assert.doesNotMatch(rawText, /sk-super-secret-value/)
  assert.doesNotMatch(rawText, /user:pass/)
  assert.doesNotMatch(rawText, /token=leak/)
  assert.doesNotMatch(rawText, /test-password/)
  assert.doesNotMatch(rawText, /test-secret/)

  const parsed = JSON.parse(rawText)
  assert.equal(parsed.sessionsCount, 2)
  assert.equal(parsed.stateCount, 1)
  assert.deepEqual(parsed.gateway, {
    displayName: 'TeleAI',
    baseUrlHost: 'api-maas.teleai.com.cn',
    configured: true,
    usingDefaultModels: false,
    models: [
      { id: 'Xing4.1-Preview', thinking: true },
      { id: 'deepseek-ai/DeepSeek-V3', thinking: true },
    ],
  })

  const fallbackRes = await handleArtifactsRequest(
    {
      request: new Request('https://example.com/artifacts/?format=json', {
        headers: { authorization: 'Bearer test-password' },
      }),
      env: { ADMIN_PASSWORD: 'test-password', ADMIN_SESSION_SECRET: 'test-secret' },
    },
    () => store,
    now,
  )
  assert.equal(fallbackRes.status, 200)
  const fallback = await fallbackRes.json()
  assert.equal(fallback.gateway.displayName, 'EdgeOne Makers')
  assert.equal(fallback.gateway.baseUrlHost, '')
  assert.equal(fallback.gateway.configured, false)
  assert.equal(fallback.gateway.usingDefaultModels, true)
  assert.equal(fallback.gateway.models.length, 7)
})

test('artifacts dashboard uses custom modal/copy UI and DELETE /artifacts/?expired=1 purges only expired entries', async () => {
  const env = { ADMIN_PASSWORD: 'test-password', ADMIN_SESSION_SECRET: 'test-secret' }
  const now = 1_760_000_000_000
  const manifest = {
    version: 1,
    updatedAt: now,
    sessions: {},
    state: {},
    artifacts: {
      active1: {
        id: 'active1',
        createdAt: now - 1000,
        expiresAt: now + 86_400_000,
        totalBytes: 4,
        files: [{ relPath: 'ok.txt', blobKey: 'artifacts/active1/ok.txt', bytes: 4, contentType: 'text/plain' }],
      },
      exp1: {
        id: 'exp1',
        createdAt: now - 10 * 86_400_000,
        expiresAt: now - 1000,
        totalBytes: 3,
        files: [{ relPath: 'old.txt', blobKey: 'artifacts/exp1/old.txt', bytes: 3, contentType: 'text/plain' }],
      },
    },
  }
  const { data, store } = createMockBlobStore(new Map<string, string | Uint8Array>([
    ['manifest.json', JSON.stringify(manifest)],
    ['artifacts/active1/ok.txt', 'good'],
    ['artifacts/exp1/old.txt', 'bad'],
  ]))
  const authHeaders = { authorization: 'Bearer test-password' }

  const dashRes = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/', { headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(dashRes.status, 200)
  const dashHtml = await dashRes.text()
  assert.match(dashHtml, /id="confirm-modal"/)
  assert.match(dashHtml, /data-copy-path/)
  assert.match(dashHtml, /清理过期 \(1\)/)
  assert.match(dashHtml, /\/_auth\/logout/)
  assert.doesNotMatch(dashHtml, /\bconfirm\(/)
  assert.doesNotMatch(dashHtml, /\balert\(/)

  const badDelete = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/', { method: 'DELETE', headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(badDelete.status, 405)

  const purgeRes = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/?expired=1', { method: 'DELETE', headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(purgeRes.status, 200)
  assert.deepEqual(await purgeRes.json(), { ok: true, purged: 1 })
  assert.equal(data.has('artifacts/exp1/old.txt'), false)
  assert.equal(data.has('artifacts/active1/ok.txt'), true)
  const nextManifest = JSON.parse(String(data.get('manifest.json')))
  assert.equal(nextManifest.artifacts.exp1, undefined)
  assert.ok(nextManifest.artifacts.active1)
})

test('artifacts handler sets CSP + Referrer-Policy for inline HTML/SVG, handles NaN expiresAt, and preserves concurrent manifest writes on DELETE', async () => {
  const env = { ADMIN_PASSWORD: 'test-password', ADMIN_SESSION_SECRET: 'test-secret' }
  const now = 1_760_000_000_000
  const manifest = {
    version: 1,
    updatedAt: now,
    sessions: {},
    state: {},
    artifacts: {
      html1: {
        id: 'html1',
        createdAt: now - 1000,
        expiresAt: now + 86_400_000,
        totalBytes: 12,
        files: [
          { relPath: 'index.html', blobKey: 'artifacts/html1/index.html', bytes: 12, contentType: 'text/html; charset=utf-8' },
          { relPath: 'icon.svg', blobKey: 'artifacts/html1/icon.svg', bytes: 10, contentType: 'image/svg+xml' },
        ],
      },
      corruptNan: {
        id: 'corruptNan',
        createdAt: now - 5000,
        expiresAt: 'invalid-nan',
        totalBytes: 5,
        files: [{ relPath: 'x.txt', blobKey: 'artifacts/corruptNan/x.txt', bytes: 5, contentType: 'text/plain' }],
      },
    },
  }
  const { data, store } = createMockBlobStore(new Map<string, string | Uint8Array>([
    ['manifest.json', JSON.stringify(manifest)],
    ['artifacts/html1/index.html', '<h1>Hi</h1>'],
    ['artifacts/html1/icon.svg', '<svg></svg>'],
    ['artifacts/corruptNan/x.txt', 'hello'],
  ]))
  const authHeaders = { authorization: 'Bearer test-password' }

  const htmlRes = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/html1/', { headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(htmlRes.status, 200)
  assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer')
  assert.match(String(htmlRes.headers.get('content-security-policy') || ''), /connect-src 'none'/)

  const svgRes = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/html1/icon.svg', { headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(svgRes.status, 200)
  assert.match(String(svgRes.headers.get('content-security-policy') || ''), /\bsandbox\b/)

  // NaN expiresAt returns 404 (not 500 RangeError) and can be purged cleanly
  const nanGet = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/corruptNan/', { headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(nanGet.status, 404)

  const purgeRes = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/?expired=1', { method: 'DELETE', headers: authHeaders }), env },
    () => store,
    now,
  )
  assert.equal(purgeRes.status, 200)
  assert.deepEqual(await purgeRes.json(), { ok: true, purged: 1 })
  assert.equal(JSON.parse(String(data.get('manifest.json'))).artifacts.corruptNan, undefined)

  // Concurrent write during DELETE blob deletion is preserved when manifest is re-read
  let injectedConcurrent = false
  const racingStore = {
    ...store,
    async delete(key: string) {
      await store.delete(key)
      if (!injectedConcurrent && key === 'artifacts/html1/index.html') {
        injectedConcurrent = true
        const m = JSON.parse(String(data.get('manifest.json')))
        m.artifacts.concurrentNew = {
          id: 'concurrentNew',
          createdAt: now,
          expiresAt: now + 86_400_000,
          totalBytes: 3,
          files: [{ relPath: 'n.txt', blobKey: 'artifacts/concurrentNew/n.txt', bytes: 3, contentType: 'text/plain' }],
        }
        data.set('manifest.json', JSON.stringify(m))
      }
    },
  }
  const delRaceRes = await handleArtifactsRequest(
    { request: new Request('https://example.com/artifacts/html1', { method: 'DELETE', headers: authHeaders }), env },
    () => racingStore,
    now,
  )
  assert.equal(delRaceRes.status, 200)
  const finalManifest = JSON.parse(String(data.get('manifest.json')))
  assert.equal(finalManifest.artifacts.html1, undefined)
  assert.ok(finalManifest.artifacts.concurrentNew, 'concurrently added artifact must survive DELETE')

  // /api/artifact HEAD+Range uses getMetadata without arrayBuffer, and forces attachment for SVG/HTML
  let arrayBufferReads = 0
  const apiStore = {
    ...store,
    async get(key: string, opts: { type?: string } = {}) {
      if (key !== 'manifest.json' && opts.type === 'arrayBuffer') arrayBufferReads += 1
      return store.get(key, opts)
    },
    async getMetadata(key: string) {
      return data.has(key) ? { size: 12 } : null
    },
  }
  data.set('artifacts/html1/icon.svg', '<svg></svg>')
  data.set('manifest.json', JSON.stringify(manifest))
  const headRangeRes = await handleArtifactDownload({
    request: {
      method: 'HEAD',
      url: 'https://example.com/api/artifact?id=html1&path=icon.svg',
      headers: { authorization: 'Bearer test-password', range: 'bytes=0-3' },
    },
    env,
  }, { store: apiStore, now })
  assert.equal(headRangeRes.status, 206)
  assert.equal(arrayBufferReads, 0)
  assert.match(String(headRangeRes.headers.get('content-disposition') || ''), /^attachment;/)
})
