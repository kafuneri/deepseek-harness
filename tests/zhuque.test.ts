import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { handleZhuqueRequest } from '../edge-functions/lib/zhuque-handler.js'
import { COOKIE_NAME } from '../agents/_auth.ts'

function b64UrlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url')
}

function makeSignedSessionCookie(secret: string, nowMs = Date.now()): string {
  const header = b64UrlJson({ alg: 'HS256', typ: 'JWT' })
  const payload = b64UrlJson({
    sub: 'admin',
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor(nowMs / 1000) + 3600,
  })
  const sig = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')
  return `${COOKIE_NAME}=${header}.${payload}.${sig}`
}

test('zhuque handler enforces ADMIN_PASSWORD config and authentication', async () => {
  const now = 1_700_000_000_000

  const unconfigured = await handleZhuqueRequest({
    request: new Request('https://example.com/toolbox/zhuque', { method: 'GET' }),
    env: {},
  }, now)
  assert.equal(unconfigured.status, 503)
  assert.equal((await unconfigured.json()).error, 'auth_not_configured')

  const unauth = await handleZhuqueRequest({
    request: new Request('https://example.com/toolbox/zhuque', { method: 'GET' }),
    env: { ADMIN_PASSWORD: 'pw-test-user-only' },
  }, now)
  assert.equal(unauth.status, 401)
  assert.equal((await unauth.json()).error, 'unauthorized')

  const wrongBearer = await handleZhuqueRequest({
    request: new Request('https://example.com/toolbox/zhuque', {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-pw', 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    }),
    env: { ADMIN_PASSWORD: 'pw-test-user-only' },
  }, now)
  assert.equal(wrongBearer.status, 401)
})

test('zhuque GET reports configuration state and image detection portal', async () => {
  const now = 1_700_000_000_000
  const envBase = {
    ADMIN_PASSWORD: 'pw-test-user-only',
    ADMIN_SESSION_SECRET: 'secret-test-123',
  }

  const unconfiguredKeyRes = await handleZhuqueRequest({
    request: new Request('https://example.com/toolbox/zhuque', {
      method: 'GET',
      headers: { authorization: 'Bearer pw-test-user-only' },
    }),
    env: envBase,
  }, now)
  assert.equal(unconfiguredKeyRes.status, 200)
  const meta1 = await unconfiguredKeyRes.json()
  assert.equal(meta1.ok, true)
  assert.equal(meta1.configured, false)
  assert.equal(meta1.endpoint, '/v1/providers/zhuque-text/classify')
  assert.deepEqual(meta1.supportedModes, ['text'])
  assert.equal(meta1.imagePortalUrl, 'https://matrix.tencent.com/ai-detect/')

  const cookie = makeSignedSessionCookie('secret-test-123', now)
  const configuredRes = await handleZhuqueRequest({
    request: new Request('https://example.com/toolbox/zhuque', {
      method: 'GET',
      headers: { cookie },
    }),
    env: {
      ...envBase,
      MAKERS_MODELS_API_KEY: 'mk-secret-key',
      MAKERS_MODELS_BASE_URL: 'https://custom-gateway.example/v1/',
    },
  }, now)
  assert.equal(configuredRes.status, 200)
  const meta2 = await configuredRes.json()
  assert.equal(meta2.configured, true)
  assert.equal(meta2.baseUrlHost, 'custom-gateway.example')
})

test('zhuque POST validates input text and missing API key', async () => {
  const now = 1_700_000_000_000
  const env = { ADMIN_PASSWORD: 'pw-test-user-only' }
  const headers = {
    authorization: 'Bearer pw-test-user-only',
    'content-type': 'application/json',
  }

  const invalidJson = await handleZhuqueRequest({
    request: new Request('https://example.com/toolbox/zhuque', {
      method: 'POST',
      headers,
      body: '{not-json',
    }),
    env,
  }, now)
  assert.equal(invalidJson.status, 400)
  assert.equal((await invalidJson.json()).error, 'invalid_json')

  const emptyText = await handleZhuqueRequest({
    request: new Request('https://example.com/toolbox/zhuque', {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '   ' }),
    }),
    env,
  }, now)
  assert.equal(emptyText.status, 400)
  assert.equal((await emptyText.json()).error, 'invalid_text')

  const tooLong = await handleZhuqueRequest({
    request: new Request('https://example.com/toolbox/zhuque', {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'a'.repeat(50_001) }),
    }),
    env,
  }, now)
  assert.equal(tooLong.status, 400)
  assert.equal((await tooLong.json()).error, 'text_too_long')

  const noKey = await handleZhuqueRequest({
    request: new Request('https://example.com/toolbox/zhuque', {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '待检测文本内容' }),
    }),
    env,
  }, now)
  assert.equal(noKey.status, 503)
  assert.equal((await noKey.json()).error, 'makers_models_key_missing')
})

test('zhuque POST forwards request to Makers Models gateway and normalizes response', async () => {
  const now = 1_700_000_000_000
  const originalFetch = globalThis.fetch
  const calls: Array<{ url: string; init: RequestInit | undefined }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return new Response(JSON.stringify({
      status: 'success',
      softmax_confidence: 0.9125,
      ratio_confidence: 0.88,
      labels_ratio: { '0': 0.12, '1': 0.78, '2': 0.1 },
      segment_labels: [
        { text: '第一段文本', label: 1, conf: 0.95, order: 0, position: [0, 5] },
        { text: '第二段文本', label: 0, conf: 0.82, order: 1 },
      ],
      usage: { total_tokens: 10 },
      makers_models_usage: { total_tokens: 18 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  try {
    const res = await handleZhuqueRequest({
      request: new Request('https://example.com/toolbox/zhuque', {
        method: 'POST',
        headers: {
          authorization: 'Bearer pw-test-user-only',
          'x-makers-models-key': 'temp-user-key-999',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text: '  待检测正文内容  ', is_merge: true }),
      }),
      env: {
        ADMIN_PASSWORD: 'pw-test-user-only',
      },
    }, now)

    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.isMerge, true)
    assert.equal(body.softmaxConfidence, 0.9125)
    assert.equal(body.ratioConfidence, 0.88)
    assert.deepEqual(body.labelsRatio, { human: 0.12, ai: 0.78, suspected: 0.1 })
    assert.equal(body.segments.length, 2)
    assert.deepEqual(body.segments[0].position, [0, 5])
    assert.deepEqual(body.usage, { chars: 10, makersTokens: 18 })

    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://ai-gateway.edgeone.link/v1/providers/zhuque-text/classify')
    assert.equal((calls[0].init?.headers as Record<string, string>)?.Authorization, 'Bearer temp-user-key-999')
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
      text: '待检测正文内容',
      is_merge: true,
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('zhuque POST redacts bearer tokens and upstream URLs on failure', async () => {
  const now = 1_700_000_000_000
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    return new Response(JSON.stringify({
      message: 'Bad Bearer top-secret-leak at https://internal.upstream.local/secret',
    }), { status: 502, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  try {
    const res = await handleZhuqueRequest({
      request: new Request('https://example.com/toolbox/zhuque', {
        method: 'POST',
        headers: {
          authorization: 'Bearer pw-test-user-only',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text: 'test input' }),
      }),
      env: {
        ADMIN_PASSWORD: 'pw-test-user-only',
        MAKERS_MODELS_API_KEY: 'mk-env-key',
      },
    }, now)

    assert.equal(res.status, 502)
    const body = await res.json()
    assert.equal(body.ok, false)
    assert.equal(body.error, 'zhuque_upstream_error')
    assert.ok(!body.message.includes('top-secret-leak'))
    assert.ok(!body.message.includes('internal.upstream.local'))
    assert.ok(body.message.includes('Bearer <redacted>'))
    assert.ok(body.message.includes('<url>'))

    // Nested error.message object is extracted cleanly (never [object Object])
    globalThis.fetch = (async () => new Response(JSON.stringify({
      error: { message: 'Quota exceeded at https://internal.local with Bearer abc+def/123=' },
    }), { status: 429 })) as typeof fetch
    const nestedErr = await handleZhuqueRequest({
      request: new Request('https://example.com/toolbox/zhuque', {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only', 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'test nested error' }),
      }),
      env: { ADMIN_PASSWORD: 'pw-test-user-only', MAKERS_MODELS_API_KEY: 'mk-env-key' },
    }, now)
    assert.equal(nestedErr.status, 429)
    const nestedBody = await nestedErr.json()
    assert.doesNotMatch(nestedBody.message, /\[object Object\]|internal\.local|abc\+def/)

    // Upstream TimeoutError returns structured 504
    globalThis.fetch = (async () => {
      throw Object.assign(new Error('Request timed out'), { name: 'TimeoutError' })
    }) as typeof fetch
    const timeoutRes = await handleZhuqueRequest({
      request: new Request('https://example.com/toolbox/zhuque', {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only', 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'test timeout' }),
      }),
      env: { ADMIN_PASSWORD: 'pw-test-user-only', MAKERS_MODELS_API_KEY: 'mk-env-key' },
    }, now)
    assert.equal(timeoutRes.status, 504)
    assert.equal((await timeoutRes.json()).error, 'zhuque_timeout')
  } finally {
    globalThis.fetch = originalFetch
  }
})
