import assert from 'node:assert/strict'
import test from 'node:test'
import { requireAdminAuth } from '../agents/_auth.ts'
import {
  config as middlewareConfig,
  COOKIE_NAME,
  DEFAULT_ARTIFACT_CONVERSATION_ID,
  middleware,
  resolveSessionSecret,
  signSessionJwt,
  verifySessionJwt,
} from '../middleware.js'

function makeContext(url: string, options: {
  method?: string
  headers?: Record<string, string>
  body?: string
  env?: Record<string, string>
} = {}) {
  let nextCalled = false
  let lastNextInit: unknown = undefined
  const request = new Request(url, {
    method: options.method ?? 'GET',
    headers: options.headers,
    ...(options.body !== undefined ? { body: options.body } : {}),
  })
  return {
    request,
    env: options.env ?? {},
    next(init?: unknown) {
      nextCalled = true
      lastNextInit = init
      return new Response('NEXT_OK', { status: 200 })
    },
    get nextCalled() {
      return nextCalled
    },
    get lastNextInit() {
      return lastNextInit
    },
  }
}

function extractCookieValue(setCookie: string | null, name: string): string {
  assert.ok(setCookie, 'Set-Cookie header should be present')
  const first = setCookie.split(';')[0] ?? ''
  const idx = first.indexOf('=')
  assert.ok(idx > 0)
  assert.equal(first.slice(0, idx).trim(), name)
  return first.slice(idx + 1).trim()
}

test('middleware matcher covers root, auth endpoints, DSH APIs, stop, artifacts, and future toolbox routes', () => {
  assert.ok(middlewareConfig.matcher.includes('/'))
  assert.ok(middlewareConfig.matcher.includes('/index.html'))
  assert.ok(middlewareConfig.matcher.includes('/_auth/:path*'))
  assert.ok(middlewareConfig.matcher.includes('/api/:path*'))
  assert.ok(middlewareConfig.matcher.includes('/stop'))
  assert.ok(middlewareConfig.matcher.includes('/toolbox/:path*'))
  assert.ok(middlewareConfig.matcher.includes('/artifacts'))
  assert.ok(middlewareConfig.matcher.includes('/artifacts/:path*'))
})

test('fail-closed: refuses access with 503 when ADMIN_PASSWORD is not configured', async () => {
  const pageCtx = makeContext('https://example.com/')
  const pageRes = await middleware(pageCtx)
  assert.equal(pageRes.status, 503)
  assert.equal(pageCtx.nextCalled, false)
  assert.match(await pageRes.text(), /ADMIN_PASSWORD/)

  const apiCtx = makeContext('https://example.com/api/session.list', { method: 'POST' })
  const apiRes = await middleware(apiCtx)
  assert.equal(apiRes.status, 503)
  assert.equal(apiCtx.nextCalled, false)
  assert.equal((await apiRes.json()).error, 'auth_not_configured')

  const statusRes = await middleware(makeContext('https://example.com/_auth/status'))
  assert.equal(statusRes.status, 200)
  assert.deepEqual(await statusRes.json(), { configured: false, authenticated: false })

  const agentDenied = requireAdminAuth({
    request: { headers: {} },
    env: {},
  })
  assert.ok(agentDenied)
  assert.equal(agentDenied.status, 503)
})

test('unauthenticated requests render login page on / and return 401 on API/stop routes', async () => {
  const env = { ADMIN_PASSWORD: 'my-secret-password', ADMIN_SESSION_SECRET: 'sess-secret' }

  const rootCtx = makeContext('https://example.com/', { env })
  const rootRes = await middleware(rootCtx)
  assert.equal(rootRes.status, 200)
  assert.equal(rootCtx.nextCalled, false)
  assert.match(await rootRes.text(), /\/_auth\/login/)

  const apiCtx = makeContext('https://example.com/api/session.list', { method: 'POST', env })
  const apiRes = await middleware(apiCtx)
  assert.equal(apiRes.status, 401)
  assert.equal(apiCtx.nextCalled, false)

  const stopCtx = makeContext('https://example.com/stop', { method: 'POST', env })
  const stopRes = await middleware(stopCtx)
  assert.equal(stopRes.status, 401)
  assert.equal(stopCtx.nextCalled, false)

  const agentDenied = requireAdminAuth({
    request: { headers: {} },
    env,
  })
  assert.ok(agentDenied)
  assert.equal(agentDenied.status, 401)
})

test('login issues HttpOnly JWT cookie accepted by both Edge middleware and Node Agent auth', async () => {
  const env = {
    ADMIN_PASSWORD: 'my-secret-password',
    ADMIN_SESSION_SECRET: 'sess-secret',
    AUTH_FAIL_DELAY_MS: '0',
  }

  const badLogin = await middleware(makeContext('https://example.com/_auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'wrong-password' }),
    env,
  }))
  assert.equal(badLogin.status, 401)
  assert.equal(badLogin.headers.get('set-cookie'), null)

  const delayedStart = Date.now()
  const delayedBad = await middleware(makeContext('https://example.com/_auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'wrong-password' }),
    env: { ...env, AUTH_FAIL_DELAY_MS: '35' },
  }))
  assert.equal(delayedBad.status, 401)
  assert.ok(Date.now() - delayedStart >= 25, 'expected AUTH_FAIL_DELAY_MS throttle on wrong password')

  const goodLogin = await middleware(makeContext('https://example.com/_auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'my-secret-password' }),
    env,
  }))
  assert.equal(goodLogin.status, 200)
  const setCookie = goodLogin.headers.get('set-cookie')
  assert.match(setCookie || '', /HttpOnly/i)
  assert.match(setCookie || '', /Secure/i)
  const jwt = extractCookieValue(setCookie, COOKIE_NAME)

  const authedRoot = makeContext('https://example.com/', {
    headers: { cookie: `${COOKIE_NAME}=${jwt}` },
    env,
  })
  const rootRes = await middleware(authedRoot)
  assert.equal(rootRes.status, 200)
  assert.equal(authedRoot.nextCalled, true)

  const authedApi = makeContext('https://example.com/api/session.prompt', {
    method: 'POST',
    headers: { cookie: `${COOKIE_NAME}=${jwt}` },
    env,
  })
  const apiRes = await middleware(authedApi)
  assert.equal(apiRes.status, 200)
  assert.equal(authedApi.nextCalled, true)

  assert.equal(requireAdminAuth({
    request: { headers: { cookie: `${COOKIE_NAME}=${jwt}` } },
    env,
  }), null)
  assert.equal(requireAdminAuth({
    request: { headers: new Headers({ Cookie: `${COOKIE_NAME}=${jwt}` }) },
    env,
  }), null)
})

test('fallback derived session secret is byte-for-byte compatible between middleware.js and agents/_auth.ts', async () => {
  const env = { ADMIN_PASSWORD: 'only-password-no-session-secret' }

  const loginRes = await middleware(makeContext('http://localhost:8088/_auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'password=only-password-no-session-secret',
    env,
  }))
  assert.equal(loginRes.status, 200)
  const setCookie = loginRes.headers.get('set-cookie') || ''
  assert.doesNotMatch(setCookie, /;\s*Secure/i)
  const jwt = extractCookieValue(setCookie, COOKIE_NAME)

  assert.equal(requireAdminAuth({
    request: { headers: { cookie: `${COOKIE_NAME}=${jwt}` } },
    env,
  }), null)
})

test('tampered or expired session cookies are rejected by both middleware and Agent auth', async () => {
  const env = { ADMIN_PASSWORD: 'my-secret-password', ADMIN_SESSION_SECRET: 'sess-secret' }
  const secret = await resolveSessionSecret(env)
  const validJwt = await signSessionJwt(secret, 3600)
  const tamperedJwt = validJwt.slice(0, -4) + 'AAAA'
  const expiredJwt = await signSessionJwt(secret, -10)

  for (const badToken of [tamperedJwt, expiredJwt, 'not.a.jwt']) {
    const ctx = makeContext('https://example.com/api/session.list', {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=${badToken}` },
      env,
    })
    const res = await middleware(ctx)
    assert.equal(res.status, 401)
    assert.equal(ctx.nextCalled, false)

    const agentRes = requireAdminAuth({
      request: { headers: { cookie: `${COOKIE_NAME}=${badToken}` } },
      env,
    })
    assert.ok(agentRes)
    assert.equal(agentRes.status, 401)
  }
})

test('Bearer ADMIN_PASSWORD works for remote agy API calls and logout clears cookie', async () => {
  const env = { ADMIN_PASSWORD: 'my-secret-password', ADMIN_SESSION_SECRET: 'sess-secret' }

  const bearerCtx = makeContext('https://example.com/toolbox/sandbox', {
    method: 'POST',
    headers: { authorization: 'Bearer my-secret-password' },
    env,
  })
  const bearerRes = await middleware(bearerCtx)
  assert.equal(bearerRes.status, 200)
  assert.equal(bearerCtx.nextCalled, true)

  assert.equal(requireAdminAuth({
    request: { headers: { Authorization: 'Bearer my-secret-password' } },
    env,
  }), null)

  const postLogout = await middleware(makeContext('https://example.com/_auth/logout', {
    method: 'POST',
    env,
  }))
  assert.equal(postLogout.status, 200)
  assert.match(postLogout.headers.get('set-cookie') || '', /Max-Age=0/)

  const getLogout = await middleware(makeContext('https://example.com/_auth/logout', {
    method: 'GET',
    env,
  }))
  assert.equal(getLogout.status, 302)
  assert.equal(getLogout.headers.get('location'), '/')
  assert.match(getLogout.headers.get('set-cookie') || '', /Max-Age=0/)
})

test('artifact routes follow site-wide auth and show login HTML for unauthenticated browsers', async () => {
  const env = { ADMIN_PASSWORD: 'my-secret-password', ADMIN_SESSION_SECRET: 'sess-secret' }

  const unconfiguredBrowser = makeContext('https://example.com/artifacts', {
    headers: { accept: 'text/html' },
    env: {},
  })
  const unconfiguredRes = await middleware(unconfiguredBrowser)
  assert.equal(unconfiguredRes.status, 503)
  assert.equal(unconfiguredBrowser.nextCalled, false)
  assert.match(await unconfiguredRes.text(), /ADMIN_PASSWORD/)

  const anonBrowserCtx = makeContext('https://example.com/artifacts/20261213-abc/index.html', {
    headers: { accept: 'text/html,application/xhtml+xml' },
    env,
  })
  const anonBrowserRes = await middleware(anonBrowserCtx)
  assert.equal(anonBrowserRes.status, 200)
  assert.equal(anonBrowserCtx.nextCalled, false)
  assert.match(await anonBrowserRes.text(), /\/_auth\/login/)

  const anonApiCtx = makeContext('https://example.com/artifacts/20261213-abc/index.html', {
    headers: { accept: 'application/json' },
    env,
  })
  const anonApiRes = await middleware(anonApiCtx)
  assert.equal(anonApiRes.status, 401)
  assert.equal(anonApiCtx.nextCalled, false)

  const secret = await resolveSessionSecret(env)
  const jwt = await signSessionJwt(secret, 3600)
  const cookieCtx = makeContext('https://example.com/artifacts', {
    headers: { cookie: `${COOKIE_NAME}=${jwt}`, accept: 'text/html' },
    env,
  })
  const cookieRes = await middleware(cookieCtx)
  assert.equal(cookieRes.status, 200)
  assert.equal(cookieCtx.nextCalled, true)

  const bearerCtx = makeContext('https://example.com/artifacts/20261213-abc/index.html', {
    headers: { authorization: 'Bearer my-secret-password' },
    env,
  })
  const bearerRes = await middleware(bearerCtx)
  assert.equal(bearerRes.status, 200)
  assert.equal(bearerCtx.nextCalled, true)
})

test('/api/artifact route handles browser login fallback and injects makers-conversation-id request header when missing', async () => {
  const env = { ADMIN_PASSWORD: 'my-secret-password', ADMIN_SESSION_SECRET: 'sess-secret' }

  const unconfiguredBrowser = makeContext('https://example.com/api/artifact?id=abc&path=test.bin', {
    headers: { accept: 'text/html' },
    env: {},
  })
  const unconfiguredRes = await middleware(unconfiguredBrowser)
  assert.equal(unconfiguredRes.status, 503)
  assert.equal(unconfiguredBrowser.nextCalled, false)
  assert.match(await unconfiguredRes.text(), /ADMIN_PASSWORD/)

  const anonBrowserCtx = makeContext('https://example.com/api/artifact?id=abc&path=test.bin', {
    headers: { accept: 'text/html,application/xhtml+xml' },
    env,
  })
  const anonBrowserRes = await middleware(anonBrowserCtx)
  assert.equal(anonBrowserRes.status, 200)
  assert.equal(anonBrowserCtx.nextCalled, false)
  assert.match(await anonBrowserRes.text(), /\/_auth\/login/)

  const anonApiCtx = makeContext('https://example.com/api/artifact?id=abc&path=test.bin', {
    headers: { accept: 'application/json' },
    env,
  })
  const anonApiRes = await middleware(anonApiCtx)
  assert.equal(anonApiRes.status, 401)
  assert.equal(anonApiCtx.nextCalled, false)

  const secret = await resolveSessionSecret(env)
  const jwt = await signSessionJwt(secret, 3600)

  const missingConvCtx = makeContext('https://example.com/api/artifact?id=abc&path=test.bin', {
    headers: { cookie: `${COOKIE_NAME}=${jwt}` },
    env,
  })
  const missingConvRes = await middleware(missingConvCtx)
  assert.equal(missingConvRes.status, 200)
  assert.equal(missingConvCtx.nextCalled, true)
  assert.deepEqual(missingConvCtx.lastNextInit, {
    request: {
      headers: {
        'x-public-origin': 'https://example.com',
        'makers-conversation-id': DEFAULT_ARTIFACT_CONVERSATION_ID,
      },
    },
  })

  const customConvCtx = makeContext('https://example.com/api/artifact?id=abc&path=test.bin', {
    headers: {
      cookie: `${COOKIE_NAME}=${jwt}`,
      'makers-conversation-id': 'custom-conv-123',
      'x-public-origin': 'https://evil-spoof.example',
    },
    env,
  })
  const customConvRes = await middleware(customConvCtx)
  assert.equal(customConvRes.status, 200)
  assert.equal(customConvCtx.nextCalled, true)
  assert.deepEqual(customConvCtx.lastNextInit, {
    request: {
      headers: {
        'x-public-origin': 'https://example.com',
      },
    },
  })
})

test('hibernated page enforces auth and /stop injects makers-conversation-id when missing', async () => {
  const env = { ADMIN_PASSWORD: 'my-secret-password', ADMIN_SESSION_SECRET: 'sess-secret' }

  const anonHib = await middleware(makeContext('https://example.com/_auth/hibernated', { env }))
  assert.equal(anonHib.status, 302)
  assert.equal(anonHib.headers.get('location'), '/')

  const secret = await resolveSessionSecret(env)
  const jwt = await signSessionJwt(secret, 3600)
  const authedHib = await middleware(makeContext('https://example.com/_auth/hibernated', {
    headers: { cookie: `${COOKIE_NAME}=${jwt}` },
    env,
  }))
  assert.equal(authedHib.status, 200)
  const hibHtml = await authedHib.text()
  assert.match(hibHtml, /工作区已保存并休眠/)
  assert.match(hibHtml, /href="\/"/)
  assert.match(hibHtml, /href="\/artifacts\/"/)
  assert.match(hibHtml, /href="\/_auth\/logout"/)

  const stopCtx = makeContext('https://example.com/stop', {
    method: 'POST',
    headers: { cookie: `${COOKIE_NAME}=${jwt}` },
    env,
  })
  const stopRes = await middleware(stopCtx)
  assert.equal(stopRes.status, 200)
  assert.equal(stopCtx.nextCalled, true)
  assert.deepEqual(stopCtx.lastNextInit, {
    request: {
      headers: {
        'x-public-origin': 'https://example.com',
        'makers-conversation-id': DEFAULT_ARTIFACT_CONVERSATION_ID,
      },
    },
  })

  // /api/* and /rpc/* overwrite spoofed x-public-origin with real edge origin
  for (const agentPath of ['/api/session.list', '/rpc/workspace.create']) {
    const spoofCtx = makeContext(`https://example.com${agentPath}`, {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${jwt}`,
        'x-public-origin': 'https://attacker.example',
      },
      env,
    })
    const spoofRes = await middleware(spoofCtx)
    assert.equal(spoofRes.status, 200)
    assert.deepEqual(spoofCtx.lastNextInit, {
      request: {
        headers: {
          'x-public-origin': 'https://example.com',
        },
      },
    })
  }

  // Malformed base64url JWT signature fails cleanly with malformed signature
  const headerPart = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payloadPart = Buffer.from(JSON.stringify({ sub: 'admin', exp: 9999999999 })).toString('base64url')
  await assert.rejects(
    verifySessionJwt(`${headerPart}.${payloadPart}.!invalid!`, secret),
    /malformed signature/,
  )
})

test('middleware protects shell HTML, /dsh.html, /toolbox-ui/* and isolates /toolbox/* conversation IDs', async () => {
  const env = { ADMIN_PASSWORD: 'my-secret-password', ADMIN_SESSION_SECRET: 'sess-secret' }

  assert.ok(middlewareConfig.matcher.includes('/dsh.html'))
  assert.ok(middlewareConfig.matcher.includes('/toolbox-ui/:path*'))
  assert.ok(middlewareConfig.matcher.includes('/toolbox/:path*'))

  for (const protectedHtml of ['https://example.com/dsh.html', 'https://example.com/toolbox-ui/sandbox.html']) {
    const anonRes = await middleware(makeContext(protectedHtml, { env }))
    assert.equal(anonRes.status, 200)
    assert.match(await anonRes.text(), /\/_auth\/login/)
  }

  const anonAssetRes = await middleware(makeContext('https://example.com/toolbox-ui/shared.css', { env }))
  assert.equal(anonAssetRes.status, 401)

  const anonApiRes = await middleware(makeContext('https://example.com/toolbox/sandbox', {
    method: 'POST',
    env,
  }))
  assert.equal(anonApiRes.status, 401)

  const secret = await resolveSessionSecret(env)
  const jwt = await signSessionJwt(secret, 3600)

  for (const agentToolPath of ['/toolbox/sandbox', '/toolbox/scrape', '/toolbox/convert']) {
    const ctx = makeContext(`https://example.com${agentToolPath}`, {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=${jwt}` },
      env,
    })
    const res = await middleware(ctx)
    assert.equal(res.status, 200)
    assert.equal(ctx.nextCalled, true)
    const headersInit = (ctx.lastNextInit as { request?: { headers?: Record<string, string> } })?.request?.headers
    assert.match(String(headersInit?.['makers-conversation-id'] || ''), /^tb-[a-z0-9]+-[0-9a-f]{8}$/)
    assert.equal(headersInit?.['x-public-origin'], 'https://example.com')
  }

  const customToolCtx = makeContext('https://example.com/toolbox/sandbox', {
    method: 'POST',
    headers: {
      cookie: `${COOKIE_NAME}=${jwt}`,
      'makers-conversation-id': 'debug-keepalive-conv-1',
    },
    env,
  })
  const customToolRes = await middleware(customToolCtx)
  assert.equal(customToolRes.status, 200)
  assert.deepEqual(customToolCtx.lastNextInit, {
    request: {
      headers: {
        'x-public-origin': 'https://example.com',
      },
    },
  })

  const zhuqueCtx = makeContext('https://example.com/toolbox/zhuque', {
    method: 'POST',
    headers: { cookie: `${COOKIE_NAME}=${jwt}` },
    env,
  })
  const zhuqueRes = await middleware(zhuqueCtx)
  assert.equal(zhuqueRes.status, 200)
  assert.equal(zhuqueCtx.lastNextInit, undefined)
})
